import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { FilterIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { catalog } from '@/api/catalog'
import type { Scope } from '@/api/types'
import { fmt } from '@/lib/format'
import { Button, ErrorNotice, Skeleton } from '@/ui/kit'
import { AvailabilityFilters } from './availability'
import { describeFilter, type FieldFilterState } from './state'
import { DatasetTree } from './tree-view'

export function DatasetPicker({
  scope,
  datasetIds,
  setDatasetIds,
  filter,
  setFilter,
  types,
  onMoreFilters,
  children,
}: {
  scope: Scope
  datasetIds: string[]
  setDatasetIds: (ids: string[]) => void
  filter: FieldFilterState
  setFilter: (change: (f: FieldFilterState) => FieldFilterState) => void
  types?: string[]
  onMoreFilters: () => void
  children?: (byType: Map<string, number> | null) => ReactNode
}) {
  const active: FieldFilterState = {
    ...filter,
    ...(types ? { field_types: types } : {}),
    dataset_ids: datasetIds,
  }
  const source = useQuery({
    queryKey: ['catalog', 'facets', scope, {}],
    queryFn: ({ signal }) => catalog.facets(scope, {}, signal),
  })
  const counts = useQuery({
    queryKey: ['catalog', 'facets', scope, active],
    queryFn: ({ signal }) => catalog.facets(scope, active, signal),
    placeholderData: keepPreviousData,
  })
  const datasets = useQuery({
    queryKey: ['catalog', 'datasets', scope, ''],
    queryFn: () => catalog.datasets(scope),
  })
  const byType = counts.data ? new Map(counts.data.types.map((t) => [t.id, t.n])) : null
  const matching = datasetIds.length
    ? [...(byType?.entries() ?? [])]
        .filter(([type]) => !types || types.includes(type))
        .reduce((sum, [, n]) => sum + n, 0)
    : null
  const more = describeFilter(
    {
      ...filter,
      ...(types ? { field_types: [] } : {}),
      underutilized: false,
      fast_d1: false,
      region_exclusive: false,
      region_agnostic: false,
    },
    scope.region,
  )

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-body text-ink">
          {matching === null ? (
            'Tick categories, themes or datasets.'
          ) : (
            <>
              <span className="num font-medium">{fmt.int(matching)}</span>{' '}
              {matching === 1 ? 'field matches' : 'fields match'}
            </>
          )}
        </span>
        <Button size="sm" variant="ghost" onClick={onMoreFilters}>
          <FilterIcon />
          More Filters in Data Explorer
        </Button>
      </div>
      {more.length > 0 && (
        <p className="text-body-compact text-ink-subtle">Also narrowed by {more.join(' · ')}</p>
      )}
      {children?.(byType)}
      <AvailabilityFilters
        scope={scope}
        counts={counts.data?.availability}
        market={source.data?.availability}
        value={filter}
        onChange={(change) => setFilter((f) => ({ ...f, ...change }))}
      />
      {datasets.isError && (
        <ErrorNotice error={datasets.error} title="Could not load dataset names and themes" />
      )}
      {source.isError && <ErrorNotice error={source.error} title="Could not load the datasets" />}
      {source.data ? (
        <DatasetTree
          scope={scope}
          source={source.data}
          counts={counts.isPlaceholderData ? undefined : counts.data}
          underutilized={!!filter.underutilized}
          datasets={datasets.data}
          value={datasetIds}
          onChange={setDatasetIds}
        />
      ) : (
        !source.isError && <Skeleton className="h-40" />
      )}
    </div>
  )
}
