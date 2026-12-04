import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { FieldFilter, FieldSortKey } from '@/api/catalog'
import type { Scope } from '@/api/types'
import { cn } from '@/lib/cn'
import { DASH, fmt, isNum } from '@/lib/format'
import { regionLabel } from '@/lib/scope'
import { type PickFrom, useDatasetPick, useFieldPick } from '@/screens/data/dataset-pick'
import { STATUS } from '@/ui/kit'
import type { Sort } from '@/ui/table'

export const STAT = cn(STATUS, 'inline-flex h-6 px-2')

export type FieldFilterState = Omit<FieldFilter, 'sort_by' | 'sort_desc' | 'limit' | 'offset'>

type Browsing = { filter: FieldFilterState; sort: Sort; chosen: boolean }

interface FieldFilterStore {
  filter: FieldFilterState
  sort: Sort
  chosen: boolean
  offset: number
  browsing: Browsing | null
  set: (change: Partial<FieldFilterState>) => void
  replace: (filter: FieldFilterState) => void
  setSort: (sort: Sort) => void
  rank: () => void
  page: (offset: number) => void
}

export const RELEVANCE = 'relevance'
const DEFAULT_SORT: Sort = { key: 'alpha_count', desc: true }

function sortAfter(previous: FieldFilterStore, filter: FieldFilterState): Sort {
  const rankable = !!filter.search && (filter.search_mode ?? 'smart') === 'smart'
  const { sort, chosen } = previous
  if (sort.key === RELEVANCE) return rankable ? sort : DEFAULT_SORT
  return rankable && !chosen ? { key: RELEVANCE, desc: true } : sort
}

export const useFieldFilter = create<FieldFilterStore>()(
  persist(
    (set) => ({
      filter: {},
      sort: DEFAULT_SORT,
      chosen: false,
      offset: 0,
      browsing: null,
      set: (change) =>
        set((s) => {
          const filter = { ...s.filter, ...change }
          const cleared = 'search' in change && !change.search && !!s.filter.search
          const chosen = cleared ? false : s.chosen
          return { filter, chosen, sort: sortAfter({ ...s, chosen }, filter), offset: 0 }
        }),
      replace: (filter) => set({ filter, sort: DEFAULT_SORT, chosen: false, offset: 0 }),
      setSort: (sort) =>
        set({
          sort: { key: sort.key as FieldSortKey, desc: sort.desc },
          chosen: true,
          offset: 0,
        }),
      rank: () => set({ sort: { key: RELEVANCE, desc: true }, chosen: false, offset: 0 }),
      page: (offset) => set({ offset }),
    }),
    {
      name: 'alpha-harness-field-filter',
      storage: createJSONStorage(() => sessionStorage),
      partialize: ({ filter, sort, chosen, browsing }) => ({ filter, sort, chosen, browsing }),
    },
  ),
)

export function startDatasetPick(
  scope: Scope,
  ids: string[],
  from: PickFrom,
  filter: FieldFilterState | null,
) {
  const { filter: own, sort, chosen, browsing } = useFieldFilter.getState()
  useFieldFilter.setState({ browsing: browsing ?? { filter: own, sort, chosen } })
  const { field_ids: fields = [], ...rest } = filter ?? {}
  useFieldPick.setState({ fields: Object.fromEntries(fields.map((id) => [id, ''])) })
  useFieldFilter.getState().replace(rest)
  useDatasetPick.getState().start(scope, ids, from)
}

export function endDatasetPick(done: boolean) {
  const pick = useDatasetPick.getState()
  const { fields } = useFieldPick.getState()
  if (done) {
    const ticked = Object.keys(fields)
    useDatasetPick.setState({
      ids: [...new Set([...pick.ids, ...Object.values(fields).filter(Boolean)])],
    })
    pick.finish(labFilter({ ...useFieldFilter.getState().filter, field_ids: ticked }))
  } else pick.cancel()
  useFieldPick.setState({ fields: {} })
  const { browsing } = useFieldFilter.getState()
  useFieldFilter.setState({
    ...(browsing ?? { filter: {}, sort: DEFAULT_SORT, chosen: false }),
    offset: 0,
    browsing: null,
  })
}

const NONE: string[] = []

export function useDatasetChoice(): [string[], (ids: string[]) => void] {
  const picking = useDatasetPick((s) => s.active)
  const picked = useDatasetPick((s) => s.ids)
  const filtered = useFieldFilter((s) => s.filter.dataset_ids ?? NONE)
  if (picking) {
    return [
      picked,
      (ids) => {
        useDatasetPick.setState({ ids })
        useFieldFilter.getState().page(0)
      },
    ]
  }
  return [filtered, (ids) => useFieldFilter.getState().set({ dataset_ids: ids })]
}

export const isActive = (v: unknown) =>
  v != null && v !== '' && v !== false && !(Array.isArray(v) && v.length === 0)

export function labFilter(filter: FieldFilterState): FieldFilterState | null {
  const kept = Object.fromEntries(
    Object.entries(filter).filter(([key, value]) => key !== 'dataset_ids' && isActive(value)),
  ) as FieldFilterState
  if (!kept.search) delete kept.search_mode
  return Object.keys(kept).length > 0 ? kept : null
}

export function describeFilter(filter: FieldFilterState, region: string): string[] {
  const range = <T>(
    name: string,
    min: T | null | undefined,
    max: T | null | undefined,
    show: (v: T) => string,
  ) => {
    const lo = min == null ? null : show(min)
    const hi = max == null ? null : show(max)
    if (lo && hi) return `${name} ${lo}\u2013${hi}`
    if (lo) return `${name} \u2265 ${lo}`
    return hi ? `${name} \u2264 ${hi}` : null
  }
  const pct = (v: number) => fmt.pct(v, 0)
  return [
    filter.search && `Search \u201c${filter.search}\u201d`,
    filter.region_agnostic && 'Region Agnostic',
    filter.region_exclusive && `${regionLabel(region)} Exclusive`,
    filter.fast_d1 && 'Fast D1',
    filter.category_ids?.length &&
      `${fmt.int(filter.category_ids.length)} ${filter.category_ids.length === 1 ? 'Category' : 'Categories'}`,
    filter.field_types?.length && filter.field_types.join(', '),
    filter.field_ids?.length &&
      `${fmt.int(filter.field_ids.length)} ${filter.field_ids.length === 1 ? 'Field' : 'Fields'}`,
    range('Instrument Coverage', filter.coverage_min, filter.coverage_max, pct),
    range('Date Coverage', filter.date_coverage_min, filter.date_coverage_max, pct),
    range('Alphas', filter.alpha_count_min, filter.alpha_count_max, fmt.int),
    range('Users', filter.user_count_min, filter.user_count_max, fmt.int),
    range(
      'Pyramid Theme Multiplier',
      filter.pyramid_multiplier_min,
      filter.pyramid_multiplier_max,
      multiplier,
    ),
    range('Date Added', filter.date_created_from, filter.date_created_to, fmt.month),
  ].filter((part): part is string => typeof part === 'string' && part.length > 0)
}

export const sameScope = (a: Scope, b: Scope) =>
  a.region === b.region &&
  a.delay === b.delay &&
  a.universe === b.universe &&
  a.instrumentType === b.instrumentType

export const multiplier = (v: number | null | undefined) =>
  isNum(v) ? `×${fmt.ratio(v, 1)}` : DASH

const NATURAL = new Intl.Collator('en-US', { numeric: true })

export function sortRows<T>(rows: T[], sort: Sort): T[] {
  const key = sort.key as keyof T
  return [...rows].sort((a, b) => {
    const x = a[key]
    const y = b[key]
    if (x == null) return y == null ? 0 : 1
    if (y == null) return -1
    const c =
      typeof x === 'string' && typeof y === 'string'
        ? NATURAL.compare(x, y)
        : x < y
          ? -1
          : x > y
            ? 1
            : 0
    return sort.desc ? -c : c
  })
}

export function parseThemes(raw: string | null): string[] {
  if (!raw) return []
  try {
    const list: unknown = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.map((t) =>
      typeof t === 'string'
        ? t
        : ((t as { name?: string; id?: string })?.name ??
          (t as { id?: string })?.id ??
          JSON.stringify(t)),
    )
  } catch {
    return [raw]
  }
}
