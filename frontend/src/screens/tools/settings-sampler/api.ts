import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type SettingsPlan = Schemas['SettingsPlan']
export type Pair = Schemas['Pair']

export interface MarketPick {
  region: string
  delay: number
  universe: string
}

export interface Holding {
  decay?: number
  truncation?: number
  pasteurization?: 'ON' | 'OFF'
  nanHandling?: 'ON' | 'OFF'
  testPeriod?: string
}

export type Source = ({ alphaId: string } | { expression: string }) & Holding

export type SampleRequest = Source & {
  markets: MarketPick[]
  neutralizations: string[]
  pairs: Pair[]
  cores: number
  marketNeutralOnly?: boolean
  truncationAgent?: boolean
  decays?: number[]
  visualization?: boolean
}

const B = '/api/tools/settings-sampler'

export const settingsSampler = {
  preview: (source: Source) => http.post<SettingsPlan>(`${B}/preview`, source),
  addTask: (body: SampleRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}

export const pairLabel = (p: Pair) =>
  p.maxTrade === 'OFF' && p.maxPosition === 'OFF'
    ? 'None'
    : p.maxTrade === 'ON'
      ? 'Max Trade'
      : 'Max Position'
