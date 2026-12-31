import type { components } from '@/api/generated'
import { http, qs } from '@/api/http'

type Schemas = components['schemas']

export type Message = Schemas['Message']
export type Activity = Schemas['Activity']
export type ActivityPeriod = Schemas['ActivityPeriod']
export type ActivityRow = Schemas['ActivityRow']
export type RegionAlphas = Schemas['RegionAlphas']
export type CategoryAlphas = Schemas['CategoryAlphas']

interface Quarter {
  name: string
  startDate: string
  endDate: string
}

export interface Standing {
  quarter: Quarter
  alphaCount: number | null
  pyramidCount: number | null
  combinedAlphaPerformance: number | null
  combinedSelectedAlphaPerformance: number | null
  combinedPowerPoolAlphaPerformance?: number | null
  combinedOsmosisPerformance?: number | null
  operatorCount: number | null
  operatorAvg: number | null
  fieldCount: number | null
  fieldAvg: number | null
  communityActivity: number | null
  maxSimulationStreak: number | null
}

export interface OsmosisScope {
  region: string
  delay: number
  pointsAllocated: number
  alphas: number
}

/** BRAIN's own shape, undocumented, so every part of it may be missing. */
export interface Summary {
  performance?: { currentLevel?: string; bestLevel?: string; current?: Standing }
  leaderboard?: { rank?: number | null }
  osmosis?: OsmosisScope[]
}

export interface Consultant {
  leaderboard?: Partial<
    Record<
      | 'weightFactor'
      | 'valueFactor'
      | 'dailyOsmosisRank'
      | 'submissionsCount'
      | 'meanProdCorrelation'
      | 'meanSelfCorrelation'
      | 'superAlphaSubmissionsCount'
      | 'superAlphaMeanProdCorrelation'
      | 'superAlphaMeanSelfCorrelation',
      number | null
    >
  >
}

const FRESH = { staleTime: 10 * 60 * 1000 }

export const summary = {
  queryKey: ['consultant', 'summary'],
  queryFn: () => http.get<Summary>('/api/consultant/summary'),
  ...FRESH,
}

export const stats = {
  queryKey: ['consultant', 'stats'],
  queryFn: () => http.get<Consultant>('/api/consultant'),
  ...FRESH,
}

export const streak = {
  queryKey: ['consultant', 'streak'],
  queryFn: () => http.get<Schemas['Streak']>('/api/consultant/streak'),
  ...FRESH,
}

export const distribution = {
  queryKey: ['consultant', 'distribution'],
  queryFn: () => http.get<Schemas['Distribution']>('/api/consultant/distribution'),
  ...FRESH,
}

export type MessageKind = 'NOTIFICATION' | 'ANNOUNCEMENT'

export const messages = (kind: MessageKind, limit: number, offset: number) => ({
  queryKey: ['consultant', 'messages', kind, limit, offset],
  queryFn: () =>
    http.get<Schemas['Messages']>(`/api/consultant/messages${qs({ kind, limit, offset })}`),
  ...FRESH,
})

export const activity = (
  name: 'simulations' | 'submissions' | 'base-payment' | 'other-payment',
) => ({
  queryKey: ['consultant', 'activity', name],
  queryFn: () => http.get<Activity>(`/api/consultant/activities/${name}`),
  ...FRESH,
})
