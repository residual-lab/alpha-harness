import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type PortfolioMember = Schemas['PortfolioMember']
export type PortfolioResult = Schemas['PortfolioResult']
export type PortfolioStats = Schemas['PortfolioStats']
export type Windows = Schemas['Windows']
export type Investability = PortfolioMember['investability']

export const portfolio = {
  members: (costBps?: number) =>
    http.get<Schemas['PortfolioMembers']>(
      costBps ? `/api/portfolio/members?costBps=${costBps}` : '/api/portfolio/members',
    ),
  sync: () => http.post<Schemas['PortfolioSyncStarted']>('/api/portfolio/sync'),
  markdown: (alphaIds: string[]) =>
    http.post<Schemas['CopiedAlphas']>('/api/portfolio/markdown', { alpha_ids: alphaIds }),
  compute: (alphaIds: string[], costBps: number) =>
    http.post<PortfolioResult>('/api/portfolio/compute', {
      alpha_ids: alphaIds,
      cost_bps: costBps,
    }),
}
