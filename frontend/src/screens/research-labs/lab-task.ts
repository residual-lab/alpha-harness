import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { MAX_DECAY } from '@/api/platform'
import type { Scope } from '@/api/types'
import { DEFAULT_SCOPE, useScope } from '@/lib/scope'
import { useDebounced } from '@/lib/use-debounced'
import { type PickFrom, useDatasetPick } from '@/screens/data/dataset-pick'
import { type FieldFilterState, startDatasetPick } from '@/screens/data/state'

export interface LabDraft {
  region: string
  delay: number
  universe: string
  datasetIds: string[]
  fieldFilter: FieldFilterState | null
  cores: number | null
  simulations: number | null
  decays: string
  onlyUniverse: boolean
  operators: string[] | null
  vectorOperators: string[] | null
  neutralizations: string[]
}

export const LAB_DEFAULTS: LabDraft = {
  region: DEFAULT_SCOPE.region,
  delay: DEFAULT_SCOPE.delay,
  universe: DEFAULT_SCOPE.universe,
  datasetIds: [],
  fieldFilter: null,
  cores: null,
  simulations: null,
  decays: '0',
  onlyUniverse: false,
  operators: null,
  vectorOperators: null,
  neutralizations: [],
}

export const MAX_SIMULATIONS = 100_000

export function decaysOf(text: string): number[] | null {
  const typed = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
  const valid =
    typed.length > 0 && typed.every((d) => Number.isInteger(d) && d >= 0 && d <= MAX_DECAY)
  return valid ? [...new Set(typed)] : null
}

type LabMarket = Pick<LabDraft, 'region' | 'delay' | 'universe' | 'datasetIds' | 'fieldFilter'>

export function useLabMarket(
  draft: LabMarket,
  set: (change: Partial<LabMarket>) => void,
  from: PickFrom,
) {
  const navigate = useNavigate()
  const [, setDataScope] = useScope('data')
  const scope: Scope = {
    instrumentType: 'EQUITY',
    region: draft.region,
    delay: draft.delay,
    universe: draft.universe,
  }
  const chosen = draft.datasetIds.length > 0

  useEffect(() => {
    const pick = useDatasetPick.getState().take(from)
    if (pick)
      set({
        region: pick.scope.region,
        delay: pick.scope.delay,
        universe: pick.scope.universe,
        datasetIds: pick.ids,
        fieldFilter: pick.extra ?? null,
      })
  }, [from, set])

  const choose = (ids = draft.datasetIds, filter = draft.fieldFilter) => {
    startDatasetPick(scope, ids, from, filter)
    setDataScope(scope)
    void navigate({ to: '/data' })
  }
  const move = (change: Partial<Scope>) => {
    const next: Partial<LabMarket> = {}
    if (change.region !== undefined) next.region = change.region
    if (change.delay !== undefined) next.delay = change.delay
    if (change.universe !== undefined) next.universe = change.universe
    const moved =
      (next.region ?? draft.region) !== draft.region || (next.delay ?? draft.delay) !== draft.delay
    if (moved) Object.assign(next, { datasetIds: [], fieldFilter: null })
    if (Object.keys(next).length) set(next)
  }
  return { chosen, scope, choose, move }
}

export function useLabPreview<Body, Plan>(
  lab: string,
  body: Body,
  preview: (body: Body, signal: AbortSignal) => Promise<Plan>,
  { enabled = true, wait = 300 }: { enabled?: boolean; wait?: number } = {},
) {
  const key = JSON.stringify(body)
  const settled = useDebounced(key, wait)
  const query = useQuery({
    queryKey: [lab, 'preview', settled],
    queryFn: ({ signal }) => preview(JSON.parse(settled) as Body, signal),
    enabled: enabled && settled === key,
    placeholderData: keepPreviousData,
  })
  return { preview: query, current: settled === key && !query.isFetching }
}

export function vectorOperatorsOf(draft: LabDraft, available: string[] | undefined): string[] {
  return draft.vectorOperators ?? (available?.includes('vec_avg') ? ['vec_avg'] : [])
}

export const offeredOnly = (chosen: string[], available: readonly { value: string }[]) =>
  available.length ? chosen.filter((v) => available.some((a) => a.value === v)) : chosen

export function labBody(
  draft: LabDraft,
  vectorOperators: string[],
  cores: number,
  neutralizations: readonly { value: string }[],
) {
  return {
    region: draft.region,
    delay: draft.delay,
    universe: draft.universe,
    only_universe: draft.onlyUniverse,
    dataset_ids: draft.datasetIds,
    field_filter: draft.fieldFilter ?? null,
    operators: draft.operators,
    vector_operators: vectorOperators,
    neutralizations: offeredOnly(draft.neutralizations, neutralizations),
    decays: decaysOf(draft.decays) ?? [],
    cores,
  }
}

export function simulationsValid(simulations: number | null, maxSimulations: number): boolean {
  return simulations !== null && simulations >= 1 && simulations <= maxSimulations
}
