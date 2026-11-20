import type { components } from './generated'
import { qs } from './http'

export interface Scope {
  instrumentType: string
  region: string
  delay: number
  universe: string
}

export interface ScopeBody {
  instrument_type: string
  region: string
  delay: number
  universe: string
}

export const toScopeBody = (scope: Scope): ScopeBody => ({
  instrument_type: scope.instrumentType,
  region: scope.region,
  delay: scope.delay,
  universe: scope.universe,
})

export const scopeQs = (
  scope: Partial<Scope> | undefined,
  extra: Record<string, string | number | boolean | null | undefined> = {},
): string =>
  qs({
    region: scope?.region,
    delay: scope?.delay,
    universe: scope?.universe,
    instrumentType: scope?.instrumentType,
    ...extra,
  })

export const scopeLabel = (scope: Scope): string =>
  `${scope.region} · D${scope.delay} · ${scope.universe}`

export interface SimulationSettings {
  instrumentType?: string
  region: string
  universe: string
  delay: number
  decay?: number
  neutralization?: string
  truncation?: number
  pasteurization?: string
  unitHandling?: string
  nanHandling?: string
  language?: string
  visualization?: boolean
  testPeriod?: string | null
  maxTrade?: string | null
  maxPosition?: string | null
  [extra: string]: unknown
}

type Schemas = components['schemas']

export type SimulationRow = Omit<Schemas['SimulationRow'], 'settings'> & {
  settings: SimulationSettings | null
}

export type EngineStatus = Schemas['EngineStatus']

export type CheckResult = 'PASS' | 'FAIL' | 'PENDING' | 'WARNING' | 'ERROR'

export interface AlphaCheck {
  name: string
  result: CheckResult | null
  limit?: unknown
  value?: unknown
  message?: string | null
  [extra: string]: unknown
}

export type SyncMarket = Schemas['SyncMarket']

export type SyncRun = Schemas['SyncRunRow'] & {
  stage?: 'fields' | 'details'
  scopesDone?: number
  scopesTotal?: number
  markets?: SyncMarket[]
}

export type Session = Schemas['Session']

export type Today = Schemas['Today']

export type BarStatus = Schemas['Bar']

export type TasksSummary = Schemas['TasksSummary']
