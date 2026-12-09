import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Columns3Icon, TagIcon } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { components } from '@/api/generated'
import { errorMessage, http } from '@/api/http'
import { fingerprint } from '@/lib/fingerprint'
import { fmt } from '@/lib/format'
import { useDebounced } from '@/lib/use-debounced'
import { alpha } from '@/screens/alpha/api'
import { AlphaActionsMenu, useFlipSign } from '@/screens/pool/shared'
import { Button, Checkbox, Input, Switch } from '@/ui/kit'
import { Dialog } from '@/ui/overlay'
import { type Column, DataTable, type Sort } from '@/ui/table'
import { ToggleTitle } from '@/ui/tile'
import { AnglesContext, GROUPS, NET_OF_COST, OPTIONS, type Option, sortValue } from './columns'
import type { AlphaTableRow } from './row'

export { type Option, option } from './columns'
export * from './row'

type NetFigures = components['schemas']['NetFigures']

interface View {
  shown: string[]
  angles: boolean
  afterCost: boolean
  bps: number
}

function legacyPortfolio(): Partial<View> | undefined {
  try {
    const saved = localStorage.getItem('alpha-harness-portfolio-columns')
    return saved ? (JSON.parse(saved) as { state?: Partial<View> }).state : undefined
  } catch {
    return undefined
  }
}

const useViews = create<{ views: Record<string, Partial<View>> }>()(
  persist(
    () => {
      const portfolio = legacyPortfolio()
      return { views: portfolio ? { portfolio } : {} }
    },
    { name: 'alpha-harness-alpha-tables' },
  ),
)

const setView = (id: string, patch: Partial<View>) =>
  useViews.setState((s) => ({ views: { ...s.views, [id]: { ...s.views[id], ...patch } } }))

const DEFAULT_BPS = 5
const MAX_TAGGED = 500

export const useCostBps = (view: string) => useViews((s) => s.views[view]?.bps ?? DEFAULT_BPS)

export function useNetBps(view: string): number | undefined {
  const on = useViews((s) => s.views[view]?.afterCost ?? false)
  const bps = useCostBps(view)
  return on && bps > 0 ? bps : undefined
}

export function CostInput({ view, disabled }: { view: string; disabled?: boolean }) {
  const bps = useCostBps(view)
  const [text, setText] = useState(String(bps))
  useEffect(() => {
    setText((current) => (Number(current) === bps ? current : String(bps)))
  }, [bps])
  return (
    <Input
      type="number"
      min={0}
      max={100}
      step={0.5}
      value={text}
      disabled={disabled}
      onChange={(e) => {
        setText(e.target.value)
        const value = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(value))
          setView(view, { bps: Math.min(100, Math.max(0, value)) })
      }}
      onBlur={() => setText(String(bps))}
      aria-label="Cost in bps"
      className="w-20"
    />
  )
}

const LOCAL_NET: (keyof NetFigures & keyof AlphaTableRow)[] = [
  'sharpe',
  'fitness',
  'returns',
  'drawdown',
  'margin',
  'trainSharpe',
  'testSharpe',
  'kRatio',
]

function useLocalNet(view: string, rows: AlphaTableRow[], on: boolean) {
  const bps = useDebounced(useNetBps(view), 400)
  const ids = useMemo(
    () => [...new Set(rows.flatMap((r) => (r.alphaId ? [r.alphaId] : [])))].sort(),
    [rows],
  )
  const idsKey = useMemo(() => fingerprint(ids), [ids])
  const charged = on ? bps : undefined
  const query = useQuery({
    queryKey: ['after-cost', idsKey, charged ?? null],
    queryFn: () =>
      http.post<components['schemas']['AfterCost']>('/api/vault/alphas/after-cost', {
        alpha_ids: ids,
        cost_bps: charged,
      }),
    enabled: charged !== undefined && ids.length > 0,
    placeholderData: keepPreviousData,
    gcTime: 30_000,
  })
  const merged = useMemo(() => {
    if (charged === undefined) return rows
    const figures = query.data?.figures ?? {}
    return rows.map((r) => {
      const net = r.alphaId ? figures[r.alphaId] : undefined
      const merged = { ...r }
      for (const key of LOCAL_NET) merged[key] = net?.[key] ?? null
      return merged
    })
  }, [rows, charged, query.data])
  return { rows: merged, pending: query.isFetching }
}

export function sortAlphas<T extends AlphaTableRow>(
  rows: T[],
  sort: Sort | null,
  overrides: Option[] = [],
  angles = false,
): T[] {
  const by =
    sort && (overrides.find((o) => o.key === sort.key) ?? OPTIONS.find((o) => o.key === sort.key))
  if (!sort || !by?.value) return rows
  return [...rows].sort((a, b) => {
    const x = sortValue(by, a, angles)
    const y = sortValue(by, b, angles)
    if (x == null) return y == null ? 0 : 1
    if (y == null) return -1
    const order = typeof x === 'string' ? x.localeCompare(String(y)) : Number(x) - Number(y)
    return sort.desc ? -order : order
  })
}

export const PASSING_ROW = 'bg-pnl-positive-tint'

export const passingRow = (r: AlphaTableRow) =>
  (r.submittable || r.pending) && !r.submitted ? PASSING_ROW : undefined

export function AlphaTable({
  view,
  label,
  rows,
  offer,
  defaults,
  overrides = [],
  afterCost = 'local',
  sort,
  onSort,
  serverSort = false,
  selected,
  onSelect,
  onRowClick,
  rowClass,
  loading,
  error,
  empty,
  maxHeight,
  page,
  openAlpha,
}: {
  view: string
  label: string
  rows: AlphaTableRow[]
  offer: string[]
  defaults: string[]
  overrides?: Option[]
  afterCost?: 'screen' | 'local'
  sort?: Sort | null
  onSort?: (sort: Sort) => void
  serverSort?: boolean
  selected?: ReadonlySet<string>
  onSelect?: (keys: string[], on: boolean) => void
  onRowClick?: (
    row: AlphaTableRow,
    event: React.MouseEvent | React.KeyboardEvent,
    shown: AlphaTableRow[],
  ) => void
  rowClass?: (shown: AlphaTableRow[]) => (row: AlphaTableRow) => string | undefined
  loading?: boolean
  error?: unknown
  empty?: ReactNode
  maxHeight?: string
  page?: number
  openAlpha?: string | null | undefined
}) {
  const saved = useViews((s) => s.views[view])
  const shown = new Set(saved?.shown ?? defaults)
  const angles = saved?.angles ?? false
  const options = OPTIONS.filter((o) => offer.includes(o.key)).map(
    (o) => overrides.find((x) => x.key === o.key) ?? o,
  )

  const { rows: netRows, pending: netPending } = useLocalNet(view, rows, afterCost === 'local')
  const netBps = useNetBps(view)
  const [ownSort, setOwnSort] = useState<Sort | null>(null)
  const current = onSort ? (sort ?? null) : ownSort
  const sorted = useMemo(
    () => (serverSort ? netRows : sortAlphas(netRows, current, overrides, angles)),
    [netRows, current, overrides, serverSort, angles],
  )
  const flip = useFlipSign()
  const sharpeOf = useMemo(() => new Map(rows.map((r) => [r.key, r.sharpe])), [rows])
  const [tagging, setTagging] = useState<ReadonlySet<string>>(() => new Set())
  const screenTicks = selected && onSelect ? { selected, onSelect } : null
  const ticks = screenTicks ?? {
    selected: new Set(sorted.flatMap((r) => (r.alphaId && tagging.has(r.alphaId) ? [r.key] : []))),
    onSelect: (keys: string[], on: boolean) => {
      const chosen = new Set(keys)
      const ids = sorted.flatMap((r) => (r.alphaId && chosen.has(r.key) ? [r.alphaId] : []))
      setTagging((now) => {
        const next = new Set(now)
        for (const id of ids) {
          if (on) next.add(id)
          else next.delete(id)
        }
        return next
      })
    },
  }

  const visibleIds = [...new Set(sorted.flatMap((r) => (r.alphaId ? [r.alphaId] : [])))]
  const tickedIds = screenTicks
    ? [...new Set(sorted.flatMap((r) => (r.alphaId && selected?.has(r.key) ? [r.alphaId] : [])))]
    : [...tagging]
  const selectIds = (ids: string[]) => {
    const wanted = new Set(ids)
    const keys = sorted.flatMap((r) => (r.alphaId && wanted.has(r.alphaId) ? [r.key] : []))
    ticks.onSelect(keys, true)
  }

  const columns: Column<AlphaTableRow>[] = [
    ...options
      .filter((o) => shown.has(o.key))
      .map((o) => ({
        ...o.column,
        sortable: serverSort ? Boolean(o.serverKey) : o.value !== undefined,
      })),
    {
      key: 'actions',
      header: (
        <ColumnsButton
          view={view}
          options={options}
          shown={shown}
          defaults={defaults}
          netKeys={afterCost === 'local' ? new Set<string>(LOCAL_NET) : NET_OF_COST}
        />
      ),
      width: '52px',
      align: 'right',
      cell: (r) =>
        r.alphaId && (
          <span
            role="group"
            aria-label="Alpha actions"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <AlphaActionsMenu
              alphaId={r.alphaId}
              links
              {...flip.offer(r.alphaId, sharpeOf.get(r.key))}
            />
          </span>
        ),
    },
  ]

  return (
    <AnglesContext.Provider value={angles}>
      <div className="flex min-w-0 flex-col gap-2">
        {(netBps !== undefined || angles) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body-compact text-ink-muted">
            {netBps !== undefined && (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                After-Cost Mode · <span className="num text-ink">{fmt.ratio(netBps, 1)} bps</span>
                {afterCost === 'local' && (
                  <span className="text-ink-subtle">· — where no daily PnL is stored</span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setView(view, { afterCost: false })}
                >
                  Turn Off
                </Button>
              </span>
            )}
            {angles && (
              <span className="inline-flex items-center gap-1.5">
                Correlations as Angles
                <Button size="sm" variant="ghost" onClick={() => setView(view, { angles: false })}>
                  Show ρ
                </Button>
              </span>
            )}
          </div>
        )}
        <AlphaIdActions
          visibleIds={visibleIds}
          tickedIds={tickedIds}
          onSelect={selectIds}
          disabled={loading ?? false}
        />
        {!screenTicks && tagging.size > 0 && (
          <TagTicked ids={[...tagging]} onDone={(left) => setTagging(new Set(left))} />
        )}
        <DataTable
          label={label}
          rows={sorted}
          rowKey={(r) => r.key}
          activeKey={openAlpha ? sorted.find((r) => r.alphaId === openAlpha)?.key : null}
          columns={columns}
          {...(current ? { sort: current } : {})}
          onSort={onSort ?? setOwnSort}
          {...ticks}
          {...(onRowClick ? { onRowClick } : {})}
          rowClass={rowClass ? rowClass(sorted) : passingRow}
          loading={(loading ?? false) || netPending}
          error={error}
          {...(empty !== undefined ? { empty } : {})}
          maxHeight={maxHeight}
          {...(page !== undefined ? { page } : {})}
        />
        {flip.dialog}
      </div>
    </AnglesContext.Provider>
  )
}

function AlphaIdActions({
  visibleIds,
  tickedIds,
  onSelect,
  disabled,
}: {
  visibleIds: string[]
  tickedIds: string[]
  onSelect: (ids: string[]) => void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const ids = [...new Set(text.split(/[\s,;]+/).filter(Boolean))]
  const available = new Set(visibleIds)
  const matched = ids.filter((id) => available.has(id))
  const missing = ids.filter((id) => !available.has(id))
  const copy = async (values: string[]) => {
    try {
      await navigator.clipboard.writeText(values.join('\n'))
      toast.success(`Copied ${fmt.int(values.length)} Alpha IDs`)
    } catch (error) {
      toast.error(errorMessage(error))
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="ghost"
        disabled={!visibleIds.length}
        onClick={() => void copy(visibleIds)}
      >
        Copy Visible IDs
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={!tickedIds.length}
        onClick={() => void copy(tickedIds)}
      >
        Copy Ticked IDs
      </Button>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setOpen(true)}>
        Tick by IDs
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Tick Alphas by ID"
        description="Paste IDs separated by spaces, commas, semicolons or new lines. Only IDs in the current table are matched. Existing ticks are kept."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={disabled || !matched.length}
              onClick={() => {
                onSelect(matched)
                toast.success(`Ticked ${fmt.int(matched.length)} matching Alpha IDs`)
                setText(missing.join('\n'))
                setOpen(false)
              }}
            >
              Tick Matching IDs
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <textarea
            aria-label="Alpha IDs"
            className="num min-h-32 w-full rounded-md border border-hairline bg-surface-1 p-2 text-ink"
            placeholder="Paste Alpha IDs here"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <span className="text-body-compact text-ink-muted">
            {fmt.int(matched.length)} matched · {fmt.int(missing.length)} not in this table
          </span>
          {missing.length > 0 && (
            <p className="max-h-24 overflow-auto break-all text-body-compact text-ink-subtle">
              {missing.join(', ')}
            </p>
          )}
        </div>
      </Dialog>
    </div>
  )
}

function TagTicked({ ids, onDone }: { ids: string[]; onDone: (left: string[]) => void }) {
  const queryClient = useQueryClient()
  const [text, setText] = useState('')
  const tags = text
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  const tooMany = ids.length > MAX_TAGGED
  const add = useMutation({
    mutationFn: () => alpha.tag(ids, tags),
    onSuccess: ({ tagged, failed }) => {
      void queryClient.invalidateQueries({ queryKey: ['pool'] })
      void queryClient.invalidateQueries({ queryKey: ['alpha'] })
      const missed = Object.keys(failed)
      if (missed.length === 0) {
        toast.success(`Tagged ${fmt.int(tagged.length)} Alpha${tagged.length === 1 ? '' : 's'}`)
        setText('')
      } else {
        toast.error(`${fmt.int(missed.length)} of ${fmt.int(ids.length)} Alphas not tagged`, {
          description: [...new Set(Object.values(failed))].join(' '),
        })
      }
      onDone(missed)
    },
  })
  return (
    <form
      className="flex flex-wrap items-center gap-2 rounded-md border border-hairline-strong bg-surface-2 p-2"
      onSubmit={(e) => {
        e.preventDefault()
        add.mutate()
      }}
    >
      <span className="text-body-compact text-ink">
        <span className="num">{fmt.int(ids.length)}</span> Alpha{ids.length === 1 ? '' : 's'} ticked
      </span>
      <Input
        aria-label="Tags to add"
        placeholder="Tag, or several separated by commas"
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="w-72"
      />
      <Button
        type="submit"
        size="sm"
        variant="primary"
        disabled={tags.length === 0 || tooMany}
        loading={add.isPending}
      >
        {!add.isPending && <TagIcon />}
        Add Tag
      </Button>
      <Button size="sm" variant="ghost" disabled={add.isPending} onClick={() => onDone([])}>
        Clear
      </Button>
      <span className="text-body-compact text-ink-subtle">
        {tooMany
          ? `At most ${fmt.int(MAX_TAGGED)} at a time.`
          : 'Saved to BRAIN, beside the tags each Alpha already has.'}
      </span>
    </form>
  )
}

function ColumnsButton({
  view,
  options,
  shown,
  defaults,
  netKeys,
}: {
  view: string
  options: Option[]
  shown: ReadonlySet<string>
  defaults: string[]
  netKeys: ReadonlySet<string>
}) {
  const [open, setOpen] = useState(false)
  const saved = useViews((s) => s.views[view])
  const afterCost = useNetBps(view) !== undefined
  const set = (keys: string[], on: boolean) =>
    setView(view, {
      shown: on ? [...new Set([...shown, ...keys])] : [...shown].filter((k) => !keys.includes(k)),
    })
  const groups = GROUPS.filter((g) => options.some((o) => o.group === g))

  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Choose columns"
        title="Choose columns"
        onClick={() => setOpen(true)}
      >
        <Columns3Icon />
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Select Columns"
        description="A group's title picks or clears the whole group."
        className="max-w-4xl"
        footer={
          <>
            <span className="mr-auto self-center text-body-compact text-ink-muted">
              * Computed Locally
            </span>
            <Button variant="ghost" onClick={() => setView(view, { shown: defaults })}>
              Reset
            </Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Done
            </Button>
          </>
        }
      >
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {groups.map((group) => {
            const mine = options.filter((o) => o.group === group)
            const keys = mine.map((o) => o.key)
            const any = keys.some((k) => shown.has(k))
            return (
              <section key={group} className="flex flex-col gap-2.5">
                <h4 className="text-body-compact font-medium text-ink-muted">
                  <ToggleTitle label={group} any={any} onToggle={() => set(keys, !any)} />
                </h4>
                {mine.map((o) => (
                  <Checkbox
                    key={o.key}
                    label={
                      afterCost && netKeys.has(o.key) ? (
                        <span className="text-pnl-positive-text">{o.label}</span>
                      ) : (
                        o.label
                      )
                    }
                    checked={shown.has(o.key)}
                    onChange={(on) => set([o.key], on)}
                  />
                ))}
              </section>
            )
          })}
        </div>
        <div className="mt-5 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-hairline-strong bg-surface-2 p-3">
            <Switch
              checked={saved?.afterCost ?? false}
              onChange={(on) => setView(view, { afterCost: on })}
              aria-label="After-Cost Mode"
            />
            <span className="text-body text-ink">After-Cost Mode</span>
            <CostInput view={view} disabled={!saved?.afterCost} />
            <span className="text-body text-ink-muted">bps</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-hairline-strong bg-surface-2 p-3">
            <Switch
              checked={saved?.angles ?? false}
              onChange={(on) => setView(view, { angles: on })}
              aria-label="Show Correlation as Angles"
            />
            <span className="text-body text-ink">Show Correlation as Angles</span>
          </div>
        </div>
      </Dialog>
    </>
  )
}
