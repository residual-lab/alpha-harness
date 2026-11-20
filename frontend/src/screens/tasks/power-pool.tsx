import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { fingerprint } from '@/lib/fingerprint'
import { labTasks, type PowerPoolCorrelation, type PowerPoolRow } from '@/screens/tasks/api'

export type { PowerPoolRow }

export interface PowerPool {
  by: Map<string, PowerPoolRow>
  found: PowerPoolCorrelation | undefined
  pending: boolean
  error: unknown
  refresh: () => Promise<unknown>
  refreshing: boolean
}

export const powerPoolTone = (r: PowerPoolRow | undefined) =>
  r === undefined
    ? undefined
    : r.verdict === 'clear' || r.verdict === 'beats' || r.verdict === 'unmeasured'
      ? r.verdict
      : 'blocked'

export function usePowerPool(alphaIds: string[]): PowerPool {
  const idsKey = useMemo(() => fingerprint(alphaIds), [alphaIds])
  const query = useQuery({
    queryKey: ['power-pool', idsKey],
    placeholderData: keepPreviousData,
    queryFn: () => labTasks.powerPoolFor(alphaIds),
    enabled: alphaIds.length > 0,
    retry: false,
    staleTime: 60_000,
    gcTime: 30_000,
  })
  const by = useMemo(
    () => new Map((query.data?.rows ?? []).map((r) => [r.alphaId, r])),
    [query.data],
  )
  return {
    by,
    found: query.data,
    pending: query.isPending,
    error: query.error,
    refresh: () => query.refetch(),
    refreshing: query.isFetching,
  }
}
