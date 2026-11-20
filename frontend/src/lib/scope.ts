import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { auth } from '@/api/core'
import { INSTRUMENT_TYPE, RA_REGIONS, REGION_AGNOSTIC_REGION } from '@/api/platform'
import type { Scope } from '@/api/types'
import { followOtherTabs } from '@/lib/tabs'

export const DEFAULT_SCOPE: Scope = {
  instrumentType: INSTRUMENT_TYPE,
  region: 'USA',
  delay: 1,
  universe: 'TOP3000',
}

export const isRegionAgnostic = (scope: { region: string }): boolean =>
  scope.region === REGION_AGNOSTIC_REGION

export const runsRegionAgnostic = (scope: { region: string }): boolean =>
  (RA_REGIONS as readonly string[]).includes(scope.region)

export const regionLabel = (region: string): string =>
  region === REGION_AGNOSTIC_REGION ? 'All Regions' : region

export const marketKey = (m: { region: string; delay: number; universe: string }): string =>
  `${m.region}|${m.delay}|${m.universe}`

const usable = (scope: Scope | undefined): Scope => scope ?? DEFAULT_SCOPE

interface ScopeStore {
  scopes: Record<string, Scope>
  set: (key: string, scope: Scope) => void
}

const useScopeStore = create<ScopeStore>()(
  persist(
    (set) => ({
      scopes: {},
      set: (key, scope) => set((state) => ({ scopes: { ...state.scopes, [key]: scope } })),
    }),
    { name: 'alpha-harness-scope' },
  ),
)
followOtherTabs(useScopeStore)

export function useScope(key: string): [Scope, (change: Partial<Scope>) => void] {
  const scope = useScopeStore((state) => usable(state.scopes[key]))
  const set = useScopeStore((state) => state.set)
  const update = useCallback(
    (change: Partial<Scope>) =>
      set(key, { ...usable(useScopeStore.getState().scopes[key]), ...change }),
    [key, set],
  )
  return [scope, update]
}

export interface Choice<V extends string = string> {
  value: V
  label: string
}

export interface ScopeOptions {
  regions: Choice[]
  delays: Choice[]
  universes: Choice[]
  neutralizations: Choice[]
  ready: boolean
  isError: boolean
}

const choices = (list: { value: string | number; label: string }[] | null | undefined): Choice[] =>
  (list ?? []).map((c) => ({
    value: String(c.value),
    label: String(c.label ?? c.value),
  }))

export function useScopeOptions(scope: Scope): ScopeOptions {
  const query = useQuery({
    queryKey: ['scope-options', scope.instrumentType, scope.region, scope.delay],
    queryFn: () =>
      auth.settingsOptions({
        instrumentType: scope.instrumentType,
        region: scope.region,
        delay: scope.delay,
      }),
    staleTime: 10 * 60 * 1000,
  })
  const fields = query.data?.fields
  return useMemo(() => {
    const universes = choices(fields?.['universe']?.choices)
    return {
      regions: choices(fields?.['region']?.choices),
      delays: choices(fields?.['delay']?.choices),
      universes,
      neutralizations: choices(fields?.['neutralization']?.choices),
      ready: universes.length > 0,
      isError: query.isError,
    }
  }, [fields, query.isError])
}
