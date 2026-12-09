import type { AlphaRow } from '@/screens/pool/api'
import type { PortfolioMember } from '@/screens/portfolio/api'
import type { RankedAlpha, TaskAlpha } from '@/screens/tasks/api'

export type Investability = 'max_trade' | 'max_position' | 'none'

export interface AlphaTableRow {
  key: string
  alphaId: string | null
  name?: string | null
  expression: string | null
  status?: string | null
  dateCreated?: string | null
  dateSubmitted?: string | null
  operatorCount?: number | null
  classifications?: string[]
  tags?: string[]
  pyramids?: string[]
  inferredPyramids?: string[]
  categories?: string[]
  raParent?: string | null

  region: string | null
  standingRegion?: string | null
  delay: number | null
  universe: string | null
  neutralization: string | null
  decay: number | null
  truncation: number | null
  investability: Investability | null

  sharpe: number | null
  turnover: number | null
  fitness: number | null
  returns: number | null
  drawdown: number | null
  margin: number | null
  trainSharpe?: number | null
  testSharpe?: number | null
  testFitness?: number | null
  longCount?: number | null
  shortCount?: number | null
  kRatio?: number | null
  incrementalSharpe?: number | null
  afterCostSharpe?: number | null

  prodCorrelation?: number | null
  selfCorrelation?: number | null
  powerPoolCorrelation?: number | null
  portfolioCorrelation?: number | null
  maxPairwiseCorrelation?: number | null

  value?: number | null
  trial?: number
  failedChecks?: string[]
  refusedBy?: string[]
  quick?: boolean
  submittable?: boolean
  pending?: boolean
  submitted?: boolean
  taskName?: string | null
  hasPnl?: boolean
  limits?: Partial<Record<string, number>>
}

const investabilityOf = (maxTrade: unknown, maxPosition: unknown): Investability =>
  maxTrade === 'ON' ? 'max_trade' : maxPosition === 'ON' ? 'max_position' : 'none'

const num = (value: unknown): number | null =>
  typeof value === 'number' ? value : value == null || value === '' ? null : Number(value)
const str = (value: unknown): string | null => (value == null ? null : String(value))

export function fromMember(m: PortfolioMember): AlphaTableRow {
  return {
    ...m,
    key: m.alphaId,
    expression: m.expression ?? null,
    neutralization: m.neutralization ?? null,
    decay: m.decay ?? null,
    truncation: m.truncation ?? null,
  }
}

export function fromRanked(r: RankedAlpha | TaskAlpha): AlphaTableRow {
  const s = r.settings ?? {}
  return {
    ...r,
    key: String(r.trialId),
    trial: r.number,
    region: str(s['region']),
    delay: num(s['delay']),
    universe: str(s['universe']),
    neutralization: str(s['neutralization']),
    decay: num(s['decay']),
    truncation: num(s['truncation']),
    investability: investabilityOf(s['maxTrade'], s['maxPosition']),
    taskName: 'taskName' in r ? r.taskName : null,
  }
}

export function fromStored(r: AlphaRow): AlphaTableRow {
  return {
    ...r,
    key: r.alphaId,
    investability: investabilityOf(r.maxTrade, r.maxPosition),
  }
}
