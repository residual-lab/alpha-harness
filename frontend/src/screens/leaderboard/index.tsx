import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { LocateFixedIcon, SearchIcon } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { today } from '@/api/core'
import { errorMessage } from '@/api/http'
import { fmt, isNum } from '@/lib/format'
import { useDebounced } from '@/lib/use-debounced'
import { LEADERBOARD_TABS } from '@/shell/nav'
import {
  Button,
  Empty,
  ErrorNotice,
  Input,
  LINK,
  Notice,
  Page,
  PageHeader,
  Panel,
  Skeleton,
  TabBar,
  TabLink,
} from '@/ui/kit'
import { Select } from '@/ui/overlay'
import { type Column, DataTable, Pager, type Sort } from '@/ui/table'
import {
  type Board,
  type BoardColumn,
  type BoardName,
  boardQuery,
  ownRow,
  placeQuery,
  rowsQuery,
} from './api'
import { columnOf, type Entry, placeColumn } from './cells'
import { Profile } from './profile'
import { StandingPanel } from './standing'

const PAGE = 50
const ANY = ''
const MANY_CHOICES = 40
/** BRAIN refuses a longer list of names: the address it goes in has a length limit. */
const MOST_NAMES = 60
const SEPARATOR = '\u001f'

export function LeaderboardScreen() {
  const { tab } = useParams({ from: '/leaderboard/$tab' })
  const known = LEADERBOARD_TABS.find((t) => t.tab === tab)
  return (
    <Page>
      <PageHeader title="Leaderboard" />
      <TabBar>
        {LEADERBOARD_TABS.map((t) => (
          <TabLink key={t.tab} to="/leaderboard/$tab" params={{ tab: t.tab }}>
            {t.label}
          </TabLink>
        ))}
      </TabBar>
      {known ? (
        <BoardView key={known.tab} name={known.tab} />
      ) : (
        <Panel>
          <Empty title={`No leaderboard called “${tab}”`}>
            <Link to="/leaderboard/$tab" params={{ tab: 'consultant' }} className={LINK}>
              Go to Consultant
            </Link>
          </Empty>
        </Panel>
      )}
    </Page>
  )
}

function BoardView({ name }: { name: BoardName }) {
  const period = useSearch({ from: '/leaderboard/$tab' }).board ?? null
  const navigate = useNavigate()
  const board = useQuery({ ...boardQuery(name, period), placeholderData: keepPreviousData })
  if (board.isPending) return <Loading />
  if (board.isError)
    return (
      <Panel bodyClassName="flex flex-col items-start gap-3">
        <ErrorNotice error={board.error} title="The leaderboard could not load" />
        <Button loading={board.isFetching} onClick={() => void board.refetch()}>
          Try again
        </Button>
      </Panel>
    )
  return (
    <BoardTable
      name={name}
      board={board.data}
      period={period ?? board.data.period ?? null}
      unfilled={period === null ? unfilledBefore(board.data) : []}
      onRetry={() => void board.refetch()}
      refreshing={board.isFetching}
      onPeriod={(next) =>
        void navigate({ to: '/leaderboard/$tab', params: { tab: name }, search: { board: next } })
      }
    />
  )
}

function Loading() {
  return (
    <>
      <Skeleton className="h-32" label="Loading the leaderboard" />
      <Panel bodyClassName="flex flex-col gap-3">
        <div className="flex gap-2">
          <Skeleton className="h-8 w-28" />
          <Skeleton className="h-8 w-56" />
        </div>
        {Array.from({ length: 10 }, (_, i) => (
          <Skeleton key={i} className="h-7" />
        ))}
      </Panel>
    </>
  )
}

/** Periods newer than the one BRAIN has filled, which it lists before anyone is on them. */
function unfilledBefore(board: Board): string[] {
  const at = board.periods.findIndex((p) => p.value === board.period)
  return board.periods.slice(0, Math.max(0, at)).map((p) => p.label)
}

/** BRAIN's filter for what was typed, or null while it matches too many names to send. */
function clauseOf(column: BoardColumn, text: string): string | null {
  const choices = (column.choices ?? []).map((c) => c.value)
  if (choices.length === 0) return `${column.name}~${text}`
  if (choices.length <= MANY_CHOICES || choices.includes(text)) return `${column.name}:${text}`
  const names = choices.filter((c) => c.toLowerCase().includes(text.toLowerCase()))
  if (names.length > MOST_NAMES) return null
  return `${column.name}:${names.length > 0 ? names.join(SEPARATOR) : text}`
}

function BoardTable({
  name,
  board,
  period,
  unfilled,
  onPeriod,
  onRetry,
  refreshing,
}: {
  name: BoardName
  board: Board
  period: string | null
  unfilled: string[]
  onPeriod: (period: string) => void
  onRetry: () => void
  refreshing: boolean
}) {
  const [groupBy, setGroupBy] = useState('user')
  const [sort, setSort] = useState<Sort | null>(null)
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [offset, setOffset] = useState(0)
  const [opened, setOpened] = useState<Entry | null>(null)
  const [located, setLocated] = useState(false)
  const queryClient = useQueryClient()
  const settled = useDebounced(typed, 400)
  const grouping = board.groupings.find((g) => g.value === groupBy) ?? board.groupings[0]
  const shown = grouping?.columns ?? []
  const allowed = grouping?.filters ?? []

  const clauses = allowed.flatMap((key) => {
    const column = board.columns[key]
    const text = settled[key]?.trim()
    return column && text ? [clauseOf(column, text)] : []
  })
  const where = clauses.filter((c) => c !== null)
  const tooWide = clauses.length > where.length
  const filtered = where.length > 0
  const me = useQuery({ queryKey: ['today'], queryFn: () => today.get() }).data?.you.userId ?? null
  const byUser = grouping?.value === 'user'
  const mine = useQuery({ ...ownRow(name, period, me), enabled: byUser && me !== null })
  const sorted = sort && shown.includes(sort.key) ? sort : null
  const page = (at: number) =>
    rowsQuery(name, {
      period,
      grouping: grouping?.value ?? 'user',
      order: sorted ? `${sorted.desc ? '-' : ''}${sorted.key}` : undefined,
      where,
      limit: PAGE,
      offset: at,
    })
  const rows = useQuery({
    ...page(offset),
    enabled: grouping !== undefined,
    placeholderData: keepPreviousData,
  })
  const fetchAhead = () => {
    if (offset + PAGE < (rows.data?.count ?? 0)) void queryClient.prefetchQuery(page(offset + PAGE))
  }

  const periodLabel = board.periods.find((p) => p.value === period)?.label
  const nothingYet = periodLabel
    ? `${periodLabel} is not available on BRAIN right now`
    : 'BRAIN has nothing on this board right now'

  const own = mine.data?.results[0]
  const absent = byUser && !filtered && mine.data?.count === 0 && (rows.data?.count ?? 0) > 0
  const order = sorted ? `${sorted.desc ? '-' : ''}${sorted.key}` : null
  const locate = useMutation({
    meta: { inline: true },
    mutationFn: async () => {
      const rank = own?.['rank']
      if (!order && isNum(rank)) return rank
      if (!order || me === null) throw new Error('Sort by a figure first.')
      return (await queryClient.fetchQuery(placeQuery(name, period, me, order))).place
    },
    onSuccess: (place) => {
      setTyped({})
      setOffset(Math.floor((place - 1) / PAGE) * PAGE)
      setLocated(true)
      toast.success(
        order
          ? `You are ${fmt.int(place)} by ${board.columns[sorted?.key ?? '']?.label ?? 'this column'}`
          : `You are ranked ${fmt.int(place)}`,
      )
    },
    onError: (error) => toast.error(errorMessage(error)),
  })
  const table = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!located || rows.isPlaceholderData) return
    const timer = setTimeout(
      () =>
        table.current
          ?.querySelector('[aria-current="true"]')
          ?.scrollIntoView({ block: 'center', inline: 'nearest' }),
      50,
    )
    return () => clearTimeout(timer)
  }, [located, rows.isPlaceholderData])

  const entries: Entry[] = [
    ...(byUser && own && !filtered
      ? [{ ...own, key: 'mine', place: located ? (locate.data ?? null) : null, mine: true }]
      : []),
    ...(rows.data?.results ?? []).map((row, i) => ({
      ...row,
      key: String(offset + i),
      place: offset + i + 1,
      mine: byUser && me !== null && row['user'] === me,
    })),
  ]
  const ranked = shown.includes('rank')
  const peak = useMemo(
    () =>
      sorted
        ? Math.max(
            0,
            ...(rows.data?.results ?? []).map((r) => Math.abs(Number(r[sorted.key]) || 0)),
          )
        : 0,
    [rows.data, sorted],
  )
  const columns: Column<Entry>[] = [
    ...(ranked ? [] : [placeColumn]),
    ...shown.flatMap((key) => {
      const column = board.columns[key]
      const blank = key === 'extras' && entries.every((r) => !(r[key] as unknown[] | null)?.length)
      return column && !blank
        ? [
            columnOf(column, {
              pinned: key === grouping?.value,
              peak: sorted?.key === key ? peak : 0,
            }),
          ]
        : []
    }),
  ]

  const drill = (row: Entry) => {
    const key = grouping?.value ?? 'user'
    const value = row[key]
    if (typeof value !== 'string' || !value) return
    if (byUser) {
      setOpened(row)
      return
    }
    restart(() => {
      setGroupBy('user')
      setSort(null)
      setTyped({ [key]: value })
    })
  }

  const sortedType = sorted ? board.columns[sorted.key]?.type : undefined
  const canLocate =
    byUser &&
    own !== undefined &&
    (order ? sortedType === 'integer' || sortedType === 'decimal' : isNum(own['rank']))

  const restart = (change: () => void) => {
    change()
    setOffset(0)
    setLocated(false)
  }

  return (
    <>
      {byUser && me !== null && grouping && (
        <StandingPanel
          name={name}
          board={board}
          period={period}
          columns={shown}
          own={own}
          loading={mine.isPending}
        />
      )}
      <Panel bodyClassName="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 max-sm:grid max-sm:grid-cols-2 max-sm:[&>*]:w-full">
          {board.periods.length > 0 && period && (
            <Select
              label={name === 'competitions' ? 'Competition' : 'Period'}
              value={period}
              onChange={(next) => restart(() => onPeriod(next))}
              items={board.periods}
            />
          )}
          {board.groupings.length > 1 && grouping && (
            <Select
              label="Group by"
              value={grouping.value}
              onChange={(next) =>
                restart(() => {
                  setGroupBy(next)
                  setSort(null)
                  setTyped({})
                })
              }
              items={board.groupings.map((g) => ({ value: g.value, label: `By ${g.label}` }))}
            />
          )}
          {allowed.map((key) => {
            const column = board.columns[key]
            return (
              column && (
                <Filter
                  key={`${grouping?.value}-${key}`}
                  column={column}
                  value={typed[key] ?? ANY}
                  onChange={(value) => restart(() => setTyped((t) => ({ ...t, [key]: value })))}
                />
              )
            )
          })}
          {(filtered || tooWide || sort) && (
            <Button
              variant="ghost"
              onClick={() =>
                restart(() => {
                  setTyped({})
                  setSort(null)
                })
              }
            >
              Reset
            </Button>
          )}
          {byUser && own && (
            <Button
              className="ml-auto max-sm:ml-0"
              loading={locate.isPending}
              disabled={!canLocate}
              title={
                canLocate ? undefined : 'BRAIN gives this board no rank. Sort by a figure first.'
              }
              onClick={() => locate.mutate()}
            >
              {!locate.isPending && <LocateFixedIcon aria-hidden />}
              Find me
            </Button>
          )}
        </div>
        {tooWide && (
          <p role="status" className="text-body-compact text-ink-subtle">
            Many names match. Keep typing to narrow it.
          </p>
        )}
        {rows.isError && entries.length > 0 && (
          <ErrorNotice error={rows.error} title="These rows could not refresh" />
        )}
        {unfilled.length > 0 && (
          <Notice tone="info">
            {unfilled.join(' and ')} is not available on BRAIN right now, so this is {periodLabel}.
          </Notice>
        )}
        {grouping ? (
          <>
            <div ref={table} className="min-w-0">
              <DataTable
                label="Leaderboard"
                rows={entries}
                columns={columns}
                rowKey={(r) => r.key}
                onRowClick={drill}
                activeKey={located ? entries.find((r) => r.mine && r.key !== 'mine')?.key : null}
                rowClass={(r) =>
                  r.mine
                    ? 'bg-primary-subtle shadow-[inset_2px_0_0_0_var(--color-primary)] hover:bg-primary-subtle'
                    : undefined
                }
                {...(sort ? { sort } : {})}
                onSort={(next) => restart(() => setSort(next))}
                loading={rows.isPending || rows.isPlaceholderData}
                error={rows.error}
                rowHeight={36}
                page={offset}
                empty={filtered ? 'Nobody matches these filters.' : nothingYet}
              />
            </div>
            <div
              role="toolbar"
              aria-label="Pages"
              className="flex flex-wrap items-center justify-between gap-2"
              onPointerEnter={fetchAhead}
              onFocus={fetchAhead}
            >
              <span className="text-body-compact text-ink-subtle">
                {absent
                  ? 'You are not on this board.'
                  : byUser
                    ? 'Open anyone to compare them with you.'
                    : 'Open one to see its people.'}
              </span>
              <Pager
                total={rows.data?.count ?? 0}
                offset={offset}
                limit={PAGE}
                onChange={(next) => {
                  setOffset(next)
                  setLocated(false)
                }}
              />
            </div>
          </>
        ) : (
          <Empty title={nothingYet}>
            {board.periods.length > 1 && <p>Pick another one above, or try this one again.</p>}
            <Button size="sm" className="mt-2" loading={refreshing} onClick={onRetry}>
              Try again
            </Button>
          </Empty>
        )}
      </Panel>
      <Profile
        name={name}
        board={board}
        columns={shown}
        them={opened}
        you={own}
        onClose={() => setOpened(null)}
      />
    </>
  )
}

function Filter({
  column,
  value,
  onChange,
}: {
  column: BoardColumn
  value: string
  onChange: (value: string) => void
}) {
  const listId = useId()
  const choices = column.choices ?? []
  if (choices.length > 0 && choices.length <= MANY_CHOICES)
    return (
      <Select
        label={column.label}
        value={value}
        onChange={onChange}
        items={[{ value: ANY, label: `Any ${column.label}` }, ...choices]}
      />
    )
  const isUser = column.name === 'user'
  return (
    <div className="relative w-56 max-w-full max-sm:col-span-2">
      <SearchIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-subtle"
      />
      <Input
        className="pl-8"
        aria-label={column.label}
        placeholder={isUser ? 'User ID, or part of it' : column.label}
        list={choices.length ? listId : undefined}
        value={value}
        onChange={(e) =>
          onChange(isUser ? e.currentTarget.value.trim().toUpperCase() : e.currentTarget.value)
        }
      />
      {choices.length > 0 && (
        <datalist id={listId}>
          {choices.map((c) => (
            <option key={c.value} value={c.value} />
          ))}
        </datalist>
      )}
    </div>
  )
}
