import type { components } from '@/api/generated'
import { ApiError, http, qs } from '@/api/http'
import type { AlphaCheck } from '@/api/types'
import type { BrainCorrelation } from '@/screens/pool/api'

type Schemas = components['schemas']

export interface PeriodBlock {
  startDate?: string
  checks?: AlphaCheck[]
  riskNeutralized?: Record<string, unknown>
  investabilityConstrained?: Record<string, unknown>
  [figure: string]: unknown
}

export type AlphaInfo = Omit<Schemas['AlphaInfo'], 'periods'> & {
  periods: Partial<Record<'train' | 'test' | 'is' | 'os' | 'prod', PeriodBlock>>
}
export type AlphaView = Omit<Schemas['AlphaView'], 'alpha'> & { alpha: AlphaInfo }
export type AlphaProperties = Schemas['AlphaProperties']
export type AlphaDescription = Schemas['AlphaDescription']

export type CorrelationKind = 'self' | 'power-pool' | 'prod'

export interface Recordset {
  schema?: {
    name?: string
    title?: string
    properties: { name: string; title?: string; type?: string }[]
  }
  records?: unknown[][]
  problem?: string
}

export type RecordsetName = 'pnl' | 'sharpe' | 'turnover' | 'yearly-stats'

export type Kept<T> = (T & { cached: true; fetchedAt: string }) | { cached: false }

export type Correlation = Kept<BrainCorrelation>

export type Read = 'cached' | 'run' | 'refresh'

const read = (mode: Read) =>
  qs({ cached_only: mode === 'cached' || null, refresh: mode === 'refresh' || null })

type Figures = Record<string, number | null | undefined>

export type Performance = Kept<{
  partition?: string[]
  stats?: { before: Figures | null; after: Figures | null }
  yearlyStats?: { before: Recordset | null; after: Recordset | null }
  pnl?: Recordset
  [score: string]: unknown
}>

const id = (alphaId: string) => encodeURIComponent(alphaId)

export const notApplicable = (error: unknown) =>
  error instanceof ApiError && [410, 412].includes(Number(error.body['platformStatus']))

export const alpha = {
  page: (alphaId: string) => http.get<AlphaView>(`/api/alphas/${id(alphaId)}/page`),
  recordset: (alphaId: string, name: RecordsetName) =>
    http.get<Recordset>(`/api/alphas/${id(alphaId)}/recordsets/${name}`),
  save: (alphaId: string, body: AlphaProperties) =>
    http.patch<AlphaInfo>(`/api/alphas/${id(alphaId)}`, body),
  tag: (alphaIds: string[], tags: string[]) =>
    http.post<Schemas['TagResult']>('/api/alphas/tags', { alpha_ids: alphaIds, tags }),
  submit: (alphaId: string) =>
    http.post<Schemas['SubmitResult']>(`/api/alphas/${id(alphaId)}/submit`),
  flip: (alphaId: string) => http.post<Schemas['AddedTask']>(`/api/alphas/${id(alphaId)}/flip`),
  describe: (alphaId: string) =>
    http.post<AlphaDescription>(`/api/alphas/${id(alphaId)}/description`),
  correlation: (alphaId: string, kind: CorrelationKind, mode: Read) =>
    http.get<Correlation>(`/api/alphas/${id(alphaId)}/correlations/${kind}${read(mode)}`),
  performance: (alphaId: string, mode: Read) =>
    http.get<Performance>(`/api/alphas/${id(alphaId)}/performance${read(mode)}`),
}
