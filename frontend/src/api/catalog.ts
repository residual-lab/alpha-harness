import type { components } from './generated'
import { http, qs } from './http'
import { type Scope, scopeQs } from './types'

type Schemas = components['schemas']

export type Market = Schemas['Market']
export type CatalogScopeRow = Schemas['CatalogScopeRow']
export type CatalogSize = Schemas['CatalogSize']
export type CatalogCounts = Schemas['CatalogCounts']
export type CatalogStats = Schemas['CatalogStats']
export type CatalogFacets = Schemas['CatalogFacets']
export type DataFieldRow = Schemas['DataFieldRow']
export type FieldPage = Schemas['FieldPage']
export type DataFieldDetail = Schemas['DataFieldDetail']
export type FieldAvailabilityRow = Schemas['FieldAvailabilityRow']
export type DatasetRow = Schemas['DatasetRow']
export type PyramidGridData = Schemas['PyramidGrid']
export type FieldOutline = Schemas['FieldOutline']

export type FieldSortKey =
  | 'field_id'
  | 'dataset_id'
  | 'category_id'
  | 'coverage'
  | 'user_count'
  | 'alpha_count'
  | 'pyramid_multiplier'
  | 'field_type'
  | 'date_coverage'
  | 'date_created'
  /** Not a column: how well the row answers the search. */
  | 'relevance'

export type FieldFilter = Omit<Partial<Schemas['FieldFilter']>, 'sort_by'> & {
  sort_by?: FieldSortKey
}

const B = '/api/catalog'

export const ALL_TIME = 'all'

export const catalog = {
  scopes: () => http.get<CatalogScopeRow[]>(`${B}/scopes`),
  size: () => http.get<CatalogSize>(`${B}/size`),
  syncAll: () => http.post<Schemas['SyncAllRun']>(`${B}/sync-all`),
  syncRegionAgnostic: () => http.post<Schemas['SyncAllRun']>(`${B}/sync-region-agnostic`),
  markets: () => http.get<Market[]>(`${B}/markets`),
  cancel: (id: number) => http.post<Schemas['Cancelled']>(`${B}/sync/runs/${id}/cancel`),

  counts: (s: Scope) => http.get<CatalogCounts>(`${B}/counts${scopeQs(s)}`),
  stats: (s: Scope) => http.get<CatalogStats>(`${B}/stats${scopeQs(s)}`),
  facets: (s: Scope, filter: FieldFilter, signal?: AbortSignal) =>
    http.post<CatalogFacets>(`${B}/facets${scopeQs(s)}`, filter, signal),
  fields: (s: Scope, filter: FieldFilter, signal?: AbortSignal) =>
    http.post<FieldPage>(`${B}/fields${scopeQs(s)}`, filter, signal),
  field: (s: Scope, id: string) =>
    http.get<DataFieldDetail>(`${B}/fields/${encodeURIComponent(id)}${scopeQs(s)}`),
  fieldAnywhere: (id: string) =>
    http.get<DataFieldDetail>(`${B}/fields/${encodeURIComponent(id)}/anywhere`),
  searchAnywhere: (search: string, limit = 40) =>
    http.get<DataFieldRow[]>(`${B}/field-search${qs({ search, limit })}`),
  availability: (id: string) =>
    http.get<FieldAvailabilityRow[]>(`${B}/fields/${encodeURIComponent(id)}/availability`),
  datasets: (s: Scope) => http.get<DatasetRow[]>(`${B}/datasets${scopeQs(s)}`),

  pyramids: (period: string | null) => http.get<PyramidGridData>(`${B}/pyramids${qs({ period })}`),
  outline: (
    s: Scope,
    pick: ({ field_ids: string[] } | { dataset_ids: string[] }) & { underutilized?: boolean },
  ) => http.post<FieldOutline>(`${B}/fields/outline${scopeQs(s)}`, pick),
}
