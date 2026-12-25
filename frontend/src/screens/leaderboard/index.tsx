import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { today } from '@/api/core'
import { DASH, fmt, isNum } from '@/lib/format'
import { useDebounced } from '@/lib/use-debounced'
import { LEADERBOARD_TABS } from '@/shell/nav'
import {
  Badge,
  Button,
  cutoffTone,
  Empty,
  ErrorNotice,
  Input,
  LINK,
  Notice,
  Page,
  PageHeader,
  Panel,
  Skeleton,
  signTone,
  TabBar,
  TabLink,
  TEXT_TONE,
} from '@/ui/kit'
import { Select } from '@/ui/overlay'
import { type Column, DataTable, Pager, type Sort } from '@/ui/table'
import {
  type Board,
  type BoardColumn,
  type BoardName,
  type BoardRow,
  boardQuery,
  ownRow,
  rowsQuery,
} from './api'

const PAGE = 50
const ANY = ''
const MANY_CHOICES = 40
/** BRAIN refuses a longer list of names: the address it goes in has a length limit. */
const MOST_NAMES = 60
const SEPARATOR = '\u001f'

type Entry = BoardRow & { key: string; place: number | null; mine: boolean }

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
  if (board.isPending) return <Skeleton className="h-96" label="Loading the leaderboard" />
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
      onPeriod={(next) =>
        void navigate({ to: '/leaderboard/$tab', params: { tab: name }, search: { board: next } })
      }
    />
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
}: {
  name: BoardName
  board: Board
  period: string | null
  unfilled: string[]
  onPeriod: (period: string) => void
}) {
  const [groupBy, setGroupBy] = useState('user')
  const [sort, setSort] = useState<Sort | null>(null)
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [offset, setOffset] = useState(0)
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
  const rows = useQuery({
    ...rowsQuery(name, {
      period,
      grouping: grouping?.value ?? 'user',
      order: sort && shown.includes(sort.key) ? `${sort.desc ? '-' : ''}${sort.key}` : undefined,
      where,
      limit: PAGE,
      offset,
    }),
    enabled: grouping !== undefined,
    placeholderData: keepPreviousData,
  })

  const periodLabel = board.periods.find((p) => p.value === period)?.label
  const nothingYet = periodLabel
    ? `BRAIN has nothing for ${periodLabel} yet`
    : 'BRAIN has nothing on this board right now'

  const own = mine.data?.results[0]
  const absent = byUser && !filtered && mine.data?.count === 0 && (rows.data?.count ?? 0) > 0
  const entries: Entry[] = [
    ...(byUser && own && !filtered ? [{ ...own, key: 'mine', place: null, mine: true }] : []),
    ...(rows.data?.results ?? []).map((row, i) => ({
      ...row,
      key: String(offset + i),
      place: offset + i + 1,
      mine: byUser && me !== null && row['user'] === me,
    })),
  ]
  const ranked = shown.includes('rank')
  const columns: Column<Entry>[] = [
    ...(ranked
      ? []
      : [
          {
            key: 'place',
            header: '#',
            width: '64px',
            align: 'right' as const,
            cell: (r: Entry) => <span className="num">{fmt.int(r.place)}</span>,
          },
        ]),
    ...shown.flatMap((key) => {
      const column = board.columns[key]
      return column ? [columnOf(column)] : []
    }),
  ]

  const restart = (change: () => void) => {
    change()
    setOffset(0)
  }

  return (
    <Panel bodyClassName="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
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
          BRAIN has not filled {unfilled.join(' or ')} yet, so this is {periodLabel}.
        </Notice>
      )}
      {grouping ? (
        <>
          <DataTable
            label="Leaderboard"
            rows={entries}
            columns={columns}
            rowKey={(r) => r.key}
            rowClass={(r) => (r.mine ? 'bg-primary-subtle' : undefined)}
            {...(sort ? { sort } : {})}
            onSort={(next) => restart(() => setSort(next))}
            loading={rows.isPending || rows.isPlaceholderData}
            error={rows.error}
            rowHeight={32}
            page={offset}
            empty={filtered ? 'Nobody matches these filters.' : nothingYet}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-body-compact text-ink-subtle">
              {absent && 'You are not on this board.'}
            </span>
            <Pager
              total={rows.data?.count ?? 0}
              offset={offset}
              limit={PAGE}
              onChange={setOffset}
            />
          </div>
        </>
      ) : (
        <Empty title={nothingYet}>{board.periods.length > 1 && 'Pick another one above.'}</Empty>
      )}
    </Panel>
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
    <div className="w-56 max-w-full">
      <Input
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

const NUMERIC = new Set(['integer', 'decimal'])
const WIDTHS: Record<string, string> = {
  rank: '80px',
  user: '140px',
  university: 'minmax(260px,2fr)',
}

function columnOf(column: BoardColumn): Column<Entry> {
  const numeric = NUMERIC.has(column.type)
  return {
    key: column.name,
    header: <span title={column.description ?? undefined}>{column.label}</span>,
    width: WIDTHS[column.name] ?? 'minmax(124px,1fr)',
    align: numeric ? 'right' : 'left',
    sortable: column.name !== 'extras',
    cell: (row) => <Cell column={column} row={row} />,
  }
}

function Cell({ column, row }: { column: BoardColumn; row: Entry }) {
  const value = row[column.name]
  if (column.name === 'user')
    return (
      <span className="flex items-center gap-2">
        <span className="num text-ink">{String(value ?? DASH)}</span>
        {row.mine && <Badge>You</Badge>}
      </span>
    )
  if (isNum(value)) {
    const change = column.name === 'dailyRankChange'
    const money = column.name.includes('PNL')
    const tone =
      change || money
        ? signTone(value)
        : column.name.startsWith('combined') || column.name.endsWith('IR')
          ? cutoffTone(value)
          : 'neutral'
    const text = column.type === 'decimal' ? fmt.ratio(value, column.rounding ?? 2) : fmt.int(value)
    return (
      <span className={`num ${TEXT_TONE[tone]}`}>{change && value > 0 ? `+${text}` : text}</span>
    )
  }
  const text = Array.isArray(value) ? value.join(', ') : value == null ? '' : String(value)
  const label = column.choices?.find((c) => c.value === text)?.label ?? text
  return (
    <span className="truncate" title={label}>
      {label.trim() || DASH}
    </span>
  )
}
