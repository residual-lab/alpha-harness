import { keepPreviousData, skipToken, useMutation, useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { CopyIcon, LeafIcon, MaximizeIcon, MinimizeIcon, SparklesIcon } from 'lucide-react'
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  catalog,
  type DataFieldRow,
  type FieldAvailabilityRow,
  type FieldFilter,
  type FieldSortKey,
} from '@/api/catalog'
import { errorMessage } from '@/api/http'
import { type Scope, scopeLabel } from '@/api/types'
import { copyText } from '@/lib/clipboard'
import { cn } from '@/lib/cn'
import { DASH, fmt } from '@/lib/format'
import { useDebounced } from '@/lib/use-debounced'
import { useDatasetPick, useFieldPick } from '@/screens/data/dataset-pick'
import { LAB_TABS } from '@/shell/nav'
import {
  Badge,
  Button,
  Chips,
  Disclosure,
  ErrorNotice,
  Fieldset,
  Input,
  KV,
  Metric,
  Panel,
  Skeleton,
} from '@/ui/kit'
import { Select, Sheet, SheetSteps } from '@/ui/overlay'
import { useMediaQuery } from '@/ui/panels'
import { type Column, DataTable, Pager, type Sort } from '@/ui/table'
import { AvailabilityFilters } from './availability'
import { parseThemes } from './dataset-tree'
import {
  describeFilter,
  endDatasetPick,
  type FieldFilterState,
  isActive,
  multiplier,
  RELEVANCE,
  STAT,
  sortRows,
  useDatasetChoice,
  useFieldFilter,
} from './state'
import { DatasetTree } from './tree-view'

const LIMIT = 100
const MAX_PICKED = 100
const TYPES = ['MATRIX', 'VECTOR', 'GROUP']

const MODES = [
  {
    value: 'smart' as const,
    label: 'Smart',
    hint: 'Ranks whole words from the Field id and its Description, best match first.',
  },
  {
    value: 'text' as const,
    label: 'Exact',
    hint: 'Matches the letters you type, anywhere in the Field id or Description.',
  },
]

function SearchMode({
  value,
  onChange,
}: {
  value: string
  onChange: (mode: 'smart' | 'text') => void
}) {
  return (
    <div
      role="group"
      aria-label="Search mode"
      className="inline-flex h-9 shrink-0 overflow-hidden rounded-sm border border-hairline"
    >
      {MODES.map((mode) => (
        <button
          key={mode.value}
          type="button"
          title={mode.hint}
          aria-pressed={value === mode.value}
          onClick={() => onChange(mode.value)}
          className={cn(
            'px-3 text-body-compact transition-colors',
            value === mode.value
              ? 'bg-surface-3 font-medium text-ink'
              : 'text-ink-subtle hover:text-ink',
          )}
        >
          {mode.label}
        </button>
      ))}
    </div>
  )
}

const COLUMNS: Column<DataFieldRow>[] = [
  {
    key: 'dataset_id',
    header: 'Dataset',
    width: 'minmax(68px,1fr)',
    sortable: true,
    cell: (r) => <Text value={r.dataset_id} mono className="text-ink-muted" />,
  },
  {
    key: 'field_id',
    header: 'Field',
    width: 'minmax(100px,1.5fr)',
    sortable: true,
    cell: (r) => (
      <span className="flex min-w-0 items-center gap-1">
        {r.underutilized && (
          <span title="Underutilized" className="shrink-0 text-pnl-positive-text">
            <LeafIcon className="size-3.5" aria-label="Underutilized" />
          </span>
        )}
        <Text value={r.field_id} mono className="text-ink" />
      </span>
    ),
  },
  {
    key: 'description',
    header: 'Description',
    width: 'minmax(96px,2.4fr)',
    cell: (r) => <Text value={r.description} className="text-ink-muted" />,
  },
  {
    key: 'category_id',
    header: 'Category',
    width: 'minmax(92px,1.2fr)',
    sortable: true,
    cell: (r) => (
      <Text
        value={[r.category_name, r.subcategory_name].filter(Boolean).join(' / ') || null}
        className="text-ink-muted"
      />
    ),
  },
  {
    key: 'field_type',
    header: 'Type',
    width: 'minmax(68px,0.6fr)',
    sortable: true,
    cell: (r) => (
      <span
        className="num truncate text-body-compact text-ink-subtle"
        title={r.field_type ?? undefined}
      >
        {r.field_type ?? DASH}
      </span>
    ),
  },
  {
    key: 'pyramid_multiplier',
    header: 'Pyramid Theme Multiplier',
    width: 'minmax(88px,0.8fr)',
    align: 'right',
    sortable: true,
    cell: (r) => multiplier(r.pyramid_multiplier),
  },
  {
    key: 'coverage',
    header: 'Instrument Coverage',
    width: 'minmax(88px,0.8fr)',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.pct(r.coverage),
  },
  {
    key: 'date_coverage',
    header: 'Date Coverage',
    width: 'minmax(80px,0.7fr)',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.pct(r.date_coverage),
  },
  {
    key: 'user_count',
    header: 'Users',
    width: 'minmax(72px,0.5fr)',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.int(r.user_count),
  },
  {
    key: 'alpha_count',
    header: 'Alphas',
    width: 'minmax(92px,0.5fr)',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.int(r.alpha_count),
  },
  {
    key: 'date_created',
    header: 'Date Added',
    width: 'minmax(108px,0.8fr)',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.month(r.date_created),
  },
]

const ADVANCED: (keyof FieldFilterState)[] = [
  'dataset_ids',
  'coverage_min',
  'coverage_max',
  'alpha_count_min',
  'alpha_count_max',
  'user_count_min',
  'user_count_max',
  'pyramid_multiplier_min',
  'pyramid_multiplier_max',
  'date_coverage_min',
  'date_coverage_max',
  'date_created_from',
  'date_created_to',
]

function useFittingColumns(): Column<DataFieldRow>[] {
  const roomForCategory = useMediaQuery('(min-width: 1340px)')
  const roomForType = useMediaQuery('(min-width: 1212px)')
  const roomForDataset = useMediaQuery('(min-width: 1084px)')
  return useMemo(() => {
    const dropped = new Set(
      [
        !roomForCategory && 'category_id',
        !roomForType && 'field_type',
        !roomForDataset && 'dataset_id',
      ].filter(Boolean),
    )
    return COLUMNS.filter((c) => !dropped.has(c.key))
  }, [roomForCategory, roomForType, roomForDataset])
}

function useFullscreen() {
  const ref = useRef<HTMLDivElement>(null)
  const [on, setOn] = useState(false)
  useEffect(() => {
    const sync = () => setOn(document.fullscreenElement === ref.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  const toggle = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    ref.current?.requestFullscreen().catch((e: unknown) => {
      toast.error('Full screen was refused', {
        description: e instanceof Error ? e.message : undefined,
      })
    })
  }
  return { ref, on, toggle }
}

export function FieldsTab({ scope }: { scope: Scope }) {
  const { filter, sort, offset, setSort, page } = useFieldFilter()
  const [datasetIds] = useDatasetChoice()
  const columns = useFittingColumns()
  const full = useFullscreen()
  const active: FieldFilterState = { ...filter, dataset_ids: datasetIds }
  const [openId, setOpenId] = useState<string | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
  const pick = (ids: string[], on: boolean) => {
    const next = new Set(picked)
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    if (next.size > MAX_PICKED) {
      toast.error(`Select at most ${MAX_PICKED} fields at once`)
      return
    }
    setPicked(next)
  }
  const copy = useMutation({
    mutationFn: () =>
      copyText(
        () =>
          catalog.outline(scope, { field_ids: [...picked], underutilized: !!filter.underutilized }),
        (outline) => outline.text,
      ),
    onSuccess: (outline) =>
      toast.success(`Copied ${fmt.int(picked.size - outline.missing.length)} Data Fields`, {
        description: outline.missing.length
          ? `Outside this market or filter, so left out: ${outline.missing.join(', ')}`
          : 'Grouped by Category, Subcategory and Dataset, ready to paste into any LLM.',
      }),
    onError: (e) => toast.error('Could not copy the Data Fields', { description: errorMessage(e) }),
  })

  const label = scopeLabel(scope)
  const seen = useRef(label)
  useEffect(() => {
    if (seen.current !== label) {
      seen.current = label
      page(0)
      setPicked(new Set())
    }
  }, [label, page])

  const body: FieldFilter = {
    ...active,
    sort_by: sort.key as FieldSortKey,
    sort_desc: sort.desc,
    limit: LIMIT,
    offset,
  }
  const query = useQuery({
    queryKey: ['catalog', 'fields', scope, body],
    queryFn: ({ signal }) => catalog.fields(scope, body, signal),
    placeholderData: keepPreviousData,
  })
  const filtered = Object.values(active).some(isActive)
  const picking = useDatasetPick((s) => s.active)
  const labFields = useFieldPick((s) => s.fields)
  const forLab = useMemo(() => new Set(Object.keys(labFields)), [labFields])
  const pickForLab = (ids: string[], on: boolean) => {
    const datasetOf = new Map(query.data?.results.map((r) => [r.field_id, r.dataset_id ?? '']))
    useFieldPick.setState(({ fields }) => {
      const next = { ...fields }
      for (const id of ids) {
        if (on) next[id] = datasetOf.get(id) ?? next[id] ?? ''
        else delete next[id]
      }
      return { fields: next }
    })
  }

  return (
    <>
      {picking && <PickBar matching={query.data?.total} />}
      <div ref={full.ref} className={cn(full.on && 'h-full overflow-auto bg-canvas p-4')}>
        <Panel
          className={cn(full.on && 'rounded-none border-0')}
          title="Fields"
          actions={
            <>
              {picked.size > 0 && (
                <>
                  <Button variant="ghost" size="sm" onClick={() => setPicked(new Set())}>
                    Clear
                  </Button>
                  <Button size="sm" onClick={() => copy.mutate()} disabled={copy.isPending}>
                    <CopyIcon aria-hidden />
                    Copy Selected Data Fields ({fmt.int(picked.size)})
                  </Button>
                </>
              )}
              <Button variant="ghost" size="sm" onClick={full.toggle}>
                {full.on ? <MinimizeIcon /> : <MaximizeIcon />}
                {full.on ? 'Exit Full Screen' : 'Full Screen'}
              </Button>
              {query.data && (
                <span className={STAT}>
                  <span className="num text-ink">{fmt.int(query.data.total)}</span>
                  fields
                </span>
              )}
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <FieldFilters scope={scope} />
            {query.isError && (query.data?.results.length ?? 0) > 0 && (
              <ErrorNotice error={query.error} title="Could not load fields" />
            )}
            <DataTable
              label="Data fields"
              rows={query.data?.results ?? []}
              columns={columns}
              rowKey={(r) => r.field_id}
              sort={sort}
              onSort={setSort}
              onRowClick={(r) => setOpenId(r.field_id)}
              activeKey={openId}
              page={offset}
              {...(picking
                ? { selected: forLab, onSelect: pickForLab }
                : { selected: picked, onSelect: pick })}
              loading={query.isPending || query.isPlaceholderData}
              error={query.error}
              maxHeight={full.on ? 'calc(100vh - 17rem)' : undefined}
              empty={
                filtered
                  ? 'No fields match these filters.'
                  : 'No fields in this market yet. Download it in BRAIN › Sync.'
              }
            />
            {query.data && (
              <Pager total={query.data.total} offset={offset} limit={LIMIT} onChange={page} />
            )}
          </div>
          <FieldSheet
            scope={scope}
            id={openId}
            ids={(query.data?.results ?? []).map((r) => r.field_id)}
            onStep={setOpenId}
            onClose={() => setOpenId(null)}
            container={full.on ? full.ref : undefined}
          />
        </Panel>
      </div>
    </>
  )
}

function PickBar({ matching }: { matching: number | undefined }) {
  const navigate = useNavigate()
  const count = useDatasetPick((s) => s.ids.length)
  const fields = useFieldPick((s) => Object.keys(s.fields).length)
  const from = useDatasetPick((s) => s.from)
  const back = (done: boolean) => {
    endDatasetPick(done)
    void navigate({ to: from })
  }

  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center gap-3 rounded-lg border border-hairline bg-surface-1 p-3">
      <Metric boxed size="sm" label="Datasets Selected" value={fmt.int(count)} />
      {fields > 0 ? (
        <Metric boxed size="sm" label="Fields Selected" value={fmt.int(fields)} />
      ) : (
        <Metric boxed size="sm" label="Matching Fields" value={fmt.int(count ? matching : null)} />
      )}
      <span className="min-w-0 flex-1 text-body-compact text-pretty text-ink-subtle">
        Choose categories, themes or datasets in More Filters. If you tick individual fields in the
        table, the lab uses only those fields.
      </span>
      <Button variant="ghost" onClick={() => back(false)}>
        Cancel
      </Button>
      <Button variant="primary" disabled={count === 0 && fields === 0} onClick={() => back(true)}>
        Use in {LAB_TABS.find((lab) => lab.to === from)?.label ?? 'the Lab'}
      </Button>
    </div>
  )
}

function FieldFilters({ scope }: { scope: Scope }) {
  const { filter, set, replace, sort, rank } = useFieldFilter()
  const [datasetIds, setDatasetIds] = useDatasetChoice()
  const picking = useDatasetPick((s) => s.active)
  const active: FieldFilterState = { ...filter, dataset_ids: datasetIds }
  const facets = useQuery({
    queryKey: ['catalog', 'facets', scope, active],
    queryFn: ({ signal }) => catalog.facets(scope, active, signal),
    placeholderData: keepPreviousData,
  })
  const tree = useQuery({
    queryKey: ['catalog', 'facets', scope, {}],
    queryFn: ({ signal }) => catalog.facets(scope, {}, signal),
  })
  const datasets = useQuery({
    queryKey: ['catalog', 'datasets', scope, ''],
    queryFn: () => catalog.datasets(scope),
  })
  const categoryNames = useMemo(
    () => new Map((tree.data?.categories ?? []).map((c) => [c.id, c.name ?? c.id])),
    [tree.data],
  )
  const stats = useQuery({
    queryKey: ['catalog', 'stats', scope],
    queryFn: () => catalog.stats(scope),
  })

  const chosenCategories = filter.category_ids
  const [landed, setLanded] = useState(false)
  useEffect(() => {
    const wanted = chosenCategories ?? []
    if (!tree.data || wanted.length === 0) return
    const ids = tree.data.datasets
      .filter((d) => d.category_id !== null && wanted.includes(d.category_id))
      .map((d) => d.id)
    if (ids.length === 0) return
    useFieldFilter.getState().set({ category_ids: [], dataset_ids: ids })
    setLanded(true)
  }, [tree.data, chosenCategories])

  const ranked = !!filter.search && (filter.search_mode ?? 'smart') === 'smart'

  const [search, setSearch] = useState(filter.search ?? '')
  const term = useDebounced(search.trim(), 250)
  useEffect(() => {
    if ((useFieldFilter.getState().filter.search ?? '') !== term) set({ search: term || null })
  }, [term, set])

  const typeCounts = new Map(facets.data?.types.map((t) => [t.id, t.n]))
  const types = [
    ...new Set([
      ...(facets.data ? facets.data.types.map((t) => t.id) : TYPES),
      ...(filter.field_types ?? []),
    ]),
  ]
  const advancedOn = ADVANCED.filter((k) => isActive(active[k])).length
  const narrowed = [
    ...(datasetIds.length
      ? [`${fmt.int(datasetIds.length)} Dataset${datasetIds.length === 1 ? '' : 's'}`]
      : []),
    ...describeFilter(
      Object.fromEntries(ADVANCED.map((k) => [k, active[k]])) as FieldFilterState,
      scope.region,
    ),
  ]
  const s = stats.data

  const more = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (picking) more.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [picking])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <SearchMode
          value={filter.search_mode ?? 'smart'}
          onChange={(mode) => set({ search_mode: mode })}
        />
        <Input
          className="w-full sm:w-64"
          placeholder="Search Field ID or Description"
          aria-label="Search fields"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {ranked && (
          <Button
            variant={sort.key === RELEVANCE ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={sort.key === RELEVANCE}
            onClick={rank}
            title="Order by how well each Field answers the search"
          >
            <SparklesIcon />
            Best Match
          </Button>
        )}
        <Chips
          label="Field type"
          value={filter.field_types ?? []}
          onChange={(v) => set({ field_types: v })}
          items={types.map((t) => ({
            value: t,
            label: (
              <span className="num">
                {t}{' '}
                <span className="text-ink-subtle">
                  {fmt.int(facets.data ? (typeCounts.get(t) ?? 0) : null)}
                </span>
              </span>
            ),
          }))}
        />
        {(filter.category_ids?.length ?? 0) > 0 && (
          <Chips
            label="Category"
            value={filter.category_ids ?? []}
            onChange={(v) => set({ category_ids: v })}
            items={(filter.category_ids ?? []).map((id) => ({
              value: id,
              title: 'Remove this Category filter',
              label: (
                <>
                  {categoryNames.get(id) ?? id} <span className="text-ink-subtle">×</span>
                </>
              ),
            }))}
          />
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={!Object.values(active).some(isActive) && !search}
          onClick={() => {
            setSearch('')
            replace({})
            setDatasetIds([])
          }}
        >
          Reset filters
        </Button>
      </div>
      <AvailabilityFilters
        scope={scope}
        counts={facets.data?.availability}
        market={tree.data?.availability}
      />
      {facets.isError && <ErrorNotice error={facets.error} title="Could not load filter choices" />}
      {stats.isError && <ErrorNotice error={stats.error} title="Could not load field statistics" />}
      {datasets.isError && (
        <ErrorNotice error={datasets.error} title="Could not load dataset names and themes" />
      )}
      {tree.isError && (
        <ErrorNotice
          error={tree.error}
          title="Could not load this market's categories and datasets"
        />
      )}

      <div ref={more} className="scroll-mt-24">
        <Disclosure
          defaultOpen={picking || landed || undefined}
          className={cn(picking && 'border-primary ring-1 ring-primary-subtle')}
          summary={
            <>
              More Filters
              {advancedOn > 0 && <Badge className="num">{advancedOn}</Badge>}
              {narrowed.length > 0 && (
                <span className="min-w-0 truncate text-body-compact text-ink-subtle group-open:hidden">
                  {narrowed.join(' · ')}
                </span>
              )}
            </>
          }
        >
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            <div className="min-w-0 md:col-span-2 xl:col-span-3">
              {tree.data ? (
                <DatasetTree
                  scope={scope}
                  source={tree.data}
                  counts={facets.isPlaceholderData ? undefined : facets.data}
                  underutilized={!!filter.underutilized}
                  datasets={datasets.data}
                  value={datasetIds}
                  onChange={setDatasetIds}
                />
              ) : (
                !tree.isError && <Skeleton className="h-40" />
              )}
            </div>
            <Range
              label="Pyramid Theme Multiplier"
              bounds={s && [ratio(s.pyramid_multiplier_min), ratio(s.pyramid_multiplier_max)]}
              step={0.1}
              min={filter.pyramid_multiplier_min}
              max={filter.pyramid_multiplier_max}
              onChange={(pyramid_multiplier_min, pyramid_multiplier_max) =>
                set({ pyramid_multiplier_min, pyramid_multiplier_max })
              }
            />
            <Range
              label="Instrument Coverage (%)"
              bounds={s && [percent(s.coverage_min), percent(s.coverage_max)]}
              scale={100}
              min={filter.coverage_min}
              max={filter.coverage_max}
              onChange={(coverage_min, coverage_max) => set({ coverage_min, coverage_max })}
            />
            <Range
              label="Date Coverage (%)"
              bounds={s && [percent(s.date_coverage_min), percent(s.date_coverage_max)]}
              scale={100}
              min={filter.date_coverage_min}
              max={filter.date_coverage_max}
              onChange={(date_coverage_min, date_coverage_max) =>
                set({ date_coverage_min, date_coverage_max })
              }
            />
            <Range
              label="Users"
              bounds={s && [count(s.user_count_min), count(s.user_count_max)]}
              min={filter.user_count_min}
              max={filter.user_count_max}
              onChange={(user_count_min, user_count_max) => set({ user_count_min, user_count_max })}
            />
            <Range
              label="Alphas"
              bounds={s && [count(s.alpha_count_min), count(s.alpha_count_max)]}
              min={filter.alpha_count_min}
              max={filter.alpha_count_max}
              onChange={(alpha_count_min, alpha_count_max) =>
                set({ alpha_count_min, alpha_count_max })
              }
            />
            <MonthRange
              label="Date Added"
              months={s?.date_added ?? []}
              counts={facets.data?.date_added}
              from={filter.date_created_from}
              to={filter.date_created_to}
              onChange={(date_created_from, date_created_to) =>
                set({ date_created_from, date_created_to })
              }
            />
          </div>
        </Disclosure>
      </div>
    </div>
  )
}

function NumberBox({
  label,
  value,
  onChange,
  scale = 1,
  step,
  placeholder,
}: {
  label: string
  value: number | null | undefined
  onChange: (value: number | null) => void
  scale?: number | undefined
  step?: number
  placeholder?: string
}) {
  const shown = value == null ? '' : String(+(value * scale).toFixed(6))
  const [text, setText] = useState(shown)
  const [waiting, setWaiting] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const same = waiting || (text === '' ? value == null : Number(text) / scale === value)
  return (
    <Input
      type="number"
      min={0}
      step={step}
      aria-label={label}
      placeholder={placeholder}
      value={same ? text : shown}
      onChange={(e) => {
        const typed = e.target.value
        setText(typed)
        setWaiting(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          setWaiting(false)
          onChange(typed === '' ? null : Number(typed) / scale)
        }, 400)
      }}
    />
  )
}

const ratio = (v: number | null | undefined) => (v == null ? '' : v.toFixed(1))
const percent = (v: number | null | undefined) => (v == null ? '' : String(Math.round(v * 100)))
const count = (v: number | null | undefined) => (v == null ? '' : fmt.int(v))

function Range({
  label,
  bounds,
  min,
  max,
  onChange,
  scale,
  step,
}: {
  label: string
  bounds?: [string, string] | null | undefined
  min: number | null | undefined
  max: number | null | undefined
  onChange: (min: number | null, max: number | null) => void
  scale?: number | undefined
  step?: number
}) {
  return (
    <Fieldset legend={label}>
      <div className="grid grid-cols-2 gap-2">
        <NumberBox
          label={`${label} minimum`}
          placeholder={bounds?.[0] || 'min'}
          scale={scale}
          {...(step === undefined ? {} : { step })}
          value={min}
          onChange={(v) => onChange(v, max ?? null)}
        />
        <NumberBox
          label={`${label} maximum`}
          placeholder={bounds?.[1] || 'max'}
          scale={scale}
          {...(step === undefined ? {} : { step })}
          value={max}
          onChange={(v) => onChange(min ?? null, v)}
        />
      </div>
    </Fieldset>
  )
}

const ANY = 'any'

const SINCE = [
  { label: 'Last month', back: 1 },
  { label: 'Last 3 months', back: 3 },
  { label: 'Last 6 months', back: 6 },
  { label: 'Last year', back: 12 },
] as const

function monthsAgo(back: number): string {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
    .toISOString()
    .slice(0, 10)
}

function MonthRange({
  label,
  months,
  counts,
  from,
  to,
  onChange,
}: {
  label: string
  months: { month: string; fields: number }[]
  counts: { month: string; fields: number }[] | undefined
  from: string | null | undefined
  to: string | null | undefined
  onChange: (from: string | null, to: string | null) => void
}) {
  const shown = new Map(counts?.map((c) => [c.month, c.fields]))
  const fieldsIn = (m: { month: string; fields: number }) =>
    counts ? (shown.get(m.month) ?? 0) : m.fields
  const choices = (keep: (month: string) => boolean) => [
    { value: ANY, label: 'Any' },
    ...months
      .filter((m) => keep(m.month))
      .map((m) => ({ value: m.month, label: `${fmt.month(m.month)} (${fmt.int(fieldsIn(m))})` })),
  ]
  const pick = (value: string) => (value === ANY ? null : value)
  return (
    <Fieldset legend={label}>
      <div className="grid grid-cols-2 gap-2">
        <Select
          label={`${label} from`}
          className="w-full"
          value={from ?? ANY}
          items={choices((m) => !to || m <= to)}
          onChange={(v) => onChange(pick(v), to ?? null)}
          disabled={months.length === 0}
        />
        <Select
          label={`${label} to`}
          className="w-full"
          value={to ?? ANY}
          items={choices((m) => !from || m >= from)}
          onChange={(v) => onChange(from ?? null, pick(v))}
          disabled={months.length === 0}
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {SINCE.map(({ label: since, back }) => {
          const start = monthsAgo(back)
          const first = months.find((m) => m.month >= start)?.month
          const on = first !== undefined && from === first && !to
          return (
            <Button
              key={since}
              size="sm"
              variant={on ? 'secondary' : 'ghost'}
              aria-pressed={on}
              disabled={first === undefined}
              onClick={() => first && onChange(first, null)}
            >
              {since}
            </Button>
          )
        })}
      </div>
    </Fieldset>
  )
}

function utilization(tag: boolean | null) {
  return tag == null ? 'Unknown' : tag ? 'Yes' : 'No'
}

const AVAILABILITY_COLUMNS: Column<FieldAvailabilityRow>[] = [
  {
    key: 'region',
    header: 'Region',
    width: '80px',
    cell: (r) => <span className="num">{r.region}</span>,
  },
  {
    key: 'delay',
    header: 'Delay',
    width: '64px',
    cell: (r) => <span className="num">{r.delay}</span>,
  },
  {
    key: 'universe',
    header: 'Universe',
    width: 'minmax(110px,1fr)',
    cell: (r) => <span className="num">{r.universe}</span>,
  },
  {
    key: 'coverage',
    header: 'Coverage',
    width: '96px',
    align: 'right',
    cell: (r) => fmt.pct(r.coverage),
  },
  {
    key: 'alpha_count',
    header: 'Alphas',
    width: '80px',
    align: 'right',
    sortable: true,
    cell: (r) => fmt.int(r.alpha_count),
  },
  {
    key: 'underutilized',
    header: 'Underutilized',
    width: '108px',
    cell: (r) => utilization(r.underutilized),
  },
]

function FieldSheet({
  scope,
  id,
  ids,
  onStep,
  onClose,
  container,
}: {
  scope: Scope
  id: string | null
  ids: string[]
  onStep: (id: string) => void
  onClose: () => void
  container?: RefObject<HTMLElement | null> | undefined
}) {
  const detail = useQuery({
    queryKey: ['catalog', 'field', scope, id],
    queryFn: id == null ? skipToken : () => catalog.field(scope, id),
  })
  const availability = useQuery({
    queryKey: ['catalog', 'availability', id],
    queryFn: id == null ? skipToken : () => catalog.availability(id),
  })
  const [availabilitySort, setAvailabilitySort] = useState<Sort>({
    key: 'alpha_count',
    desc: true,
  })
  const availabilityRows = useMemo(
    () => sortRows(availability.data ?? [], availabilitySort),
    [availability.data, availabilitySort],
  )
  const d = detail.data
  const themes = parseThemes(d?.themes ?? null).map((theme) => theme.name)
  const picking = useDatasetPick((s) => s.active)
  const [chosen, choose] = useDatasetChoice()
  const dataset = d?.dataset_id
  const ticked = dataset != null && chosen.includes(dataset)

  return (
    <Sheet
      open={id != null}
      onOpenChange={(open) => !open && onClose()}
      container={container}
      title={<span className="num">{id}</span>}
      actions={<SheetSteps ids={ids} id={id} onStep={onStep} noun="Field" />}
      description={d?.description ?? (detail.isPending ? 'Loading…' : 'No description.')}
    >
      <div className="flex flex-col gap-4">
        {detail.isError ? (
          <ErrorNotice error={detail.error} title="Could not load this field" />
        ) : !d ? (
          <Skeleton className="h-56" />
        ) : (
          <div className="flex flex-col gap-3">
            {picking && dataset && (
              <Button
                size="sm"
                variant={ticked ? 'secondary' : 'primary'}
                className="self-start"
                onClick={() =>
                  choose(ticked ? chosen.filter((x) => x !== dataset) : [...chosen, dataset])
                }
              >
                {ticked ? `Untick Dataset ${dataset}` : `Tick Dataset ${dataset}`}
              </Button>
            )}
            <KV
              items={[
                ['Dataset', d.dataset_id ?? DASH],
                ['Category', d.category_name ?? DASH],
                ['Subcategory', d.subcategory_name ?? DASH],
                ['Type', d.field_type ?? DASH],
                ['Instrument Coverage', fmt.pct(d.coverage)],
                ['Date Coverage', fmt.pct(d.date_coverage)],
                ['Underutilized', utilization(d.underutilized)],
                ['Alpha Count', fmt.int(d.alpha_count)],
                ['User Count', fmt.int(d.user_count)],
                ['Pyramid Theme Multiplier', multiplier(d.pyramid_multiplier)],
                ['Scope', `${d.region} · D${d.delay} · ${d.universe}`],
                ['Date Added', fmt.month(d.date_created)],
                ['Downloaded', fmt.dateTime(d.synced_at)],
              ]}
            />
            {themes.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {themes.map((t) => (
                  <Badge key={t} tone="outline">
                    {t}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        )}

        <section className="flex flex-col gap-2">
          <h3 className="text-title">Available in</h3>
          {availability.isError ? (
            <ErrorNotice error={availability.error} title="Could not check availability" />
          ) : (
            <DataTable
              label="Field availability"
              rows={availabilityRows}
              columns={AVAILABILITY_COLUMNS}
              sort={availabilitySort}
              onSort={setAvailabilitySort}
              rowKey={(r) => `${r.instrument_type}/${r.region}/${r.delay}/${r.universe}`}
              loading={availability.isPending}
              maxHeight="40vh"
              empty="No downloaded market has this field."
            />
          )}
        </section>
      </div>
    </Sheet>
  )
}

export function Text({
  value,
  mono,
  className,
}: {
  value: string | null | undefined
  mono?: boolean
  className?: string
}) {
  if (!value) return <span className="text-ink-subtle">{DASH}</span>
  return (
    <span title={value} className={cn('truncate', mono && 'num', className)}>
      {value}
    </span>
  )
}
