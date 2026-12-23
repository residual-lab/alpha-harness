import { queryOptions } from '@tanstack/react-query'
import type { components } from '@/api/generated'
import { http, qs } from '@/api/http'
import { PLATFORM_ALPHA_URL } from '@/api/platform'
import type { AlphaCheck, Scope } from '@/api/types'

export type AlphaMetricKey =
  | 'sharpe'
  | 'fitness'
  | 'turnover'
  | 'returns'
  | 'drawdown'
  | 'margin'
  | 'operator_count'
  | 'calmar'
export type AlphaSortKey = AlphaMetricKey | 'date_created' | 'date_submitted'

export interface AlphaPageRequest {
  submitted?: boolean
  sort_by?: AlphaSortKey
  sort_desc?: boolean
  regions?: string[] | null
  delays?: number[] | null
  universes?: string[] | null
  minimum?: Partial<Record<AlphaMetricKey, number>>
  maximum?: Partial<Record<AlphaMetricKey, number>>
  search?: string | null
  tags?: string[] | null
  tags_all?: boolean
  created_after?: string | null
  created_before?: string | null
  evolvable?: boolean
  limit?: number
  offset?: number
}

type Schemas = components['schemas']

export type VaultOverview = Schemas['VaultOverview']
export type AlphaRow = Schemas['AlphaRow']
export type AlphaPage = Schemas['AlphaPage']
export type AlphaSettings = Schemas['AlphaSettings']
export type AlphaDetail = Omit<Schemas['AlphaDetail'], 'checks'> & { checks: AlphaCheck[] }
export type DatasetUse = Schemas['DatasetUse']
export type DatasetSource = Schemas['DatasetSource']
export type DatasetAlpha = Schemas['DatasetAlpha']
export type AlphaPnl = Schemas['AlphaPnl']
export type SubmittableAlpha = Omit<Schemas['SubmittableAlpha'], 'checks'> & {
  checks: AlphaCheck[]
}
export type SubmittableResponse = Omit<
  Schemas['SubmittableResponse'],
  'alphas' | 'shortlist' | 'nearMissAlphas'
> & {
  alphas: SubmittableAlpha[]
  shortlist: SubmittableAlpha[]
  nearMissAlphas: SubmittableAlpha[]
}

export interface BrainCorrelation {
  schema?: {
    name?: string
    title?: string
    properties: { name: string; title?: string; type?: string }[]
  }
  records?: unknown[][]
  min?: number
  max?: number
  [k: string]: unknown
}

export const BRAIN_ALPHA_URL = (alphaId: string) => `${PLATFORM_ALPHA_URL}${alphaId}`

export const alphaIdOf = (text: string) =>
  /worldquantbrain\.com\/alphas?\/([A-Za-z0-9]+)/.exec(text)?.[1] ?? text

export const pool = {
  overview: () => http.get<VaultOverview>('/api/vault'),
  summary: () => http.get<Record<string, number>>('/api/alphas/summary'),
  sync: () => http.post<Schemas['JobStarted']>('/api/vault/sync'),
  datasets: () => http.post<Schemas['DatasetUsage']>('/api/vault/datasets'),
  datasetAlphas: (datasetId: string, offset: number, limit: number) =>
    http.get<DatasetAlpha[]>(
      `/api/vault/datasets/alphas${qs({ dataset_id: datasetId, offset, limit })}`,
    ),
  query: (body: AlphaPageRequest) => http.post<AlphaPage>('/api/vault/alphas/query', body),
  group: (body: AlphaPageRequest) =>
    http.post<Schemas['AlphaGroup']>('/api/vault/alphas/group', body),
  importTagged: (tags: string[]) =>
    http.post<Schemas['JobStarted']>('/api/vault/import-tagged', { tags }),
  downloadPnl: (alphaIds: string[]) =>
    http.post<Schemas['JobStarted']>('/api/vault/download-pnl', { alphaIds }),
  detail: (alphaId: string) =>
    http.get<AlphaDetail>(`/api/vault/alphas/${encodeURIComponent(alphaId)}/detail`),
  pnl: (alphaId: string) =>
    http.get<AlphaPnl>(`/api/vault/alphas/${encodeURIComponent(alphaId)}/pnl`),
  submittable: (scope: Scope, limit = 200, implausible = false) =>
    http.get<SubmittableResponse>(
      `/api/vault/submittable${qs({ region: scope.region, delay: scope.delay, universe: scope.universe, instrument_type: scope.instrumentType, limit, implausible: implausible || undefined })}`,
    ),
  everywhere: queryOptions({
    queryKey: ['pool', 'submittable-count'],
    queryFn: () => http.get<SubmittableResponse>('/api/vault/submittable?limit=1&shortlist=false'),
  }),
  check: (alphaId: string) =>
    http.get<{ is?: { checks?: AlphaCheck[] } }>(
      `/api/alphas/${encodeURIComponent(alphaId)}/check`,
    ),
}
