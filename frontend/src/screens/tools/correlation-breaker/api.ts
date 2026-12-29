import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type BreakerPlan = Schemas['BreakerPlan']

export interface Reshape {
  id: string
  name: string
  code: string
}

export interface BreakerRequest {
  alphaId: string
  recipes: string[]
  custom: Reshape[]
  maxOperators: number | null
  maxDataFields: number | null
  cores: number
}

const B = '/api/tools/correlation-breaker'

export const correlationBreaker = {
  preview: (body: BreakerRequest) => http.post<BreakerPlan>(`${B}/preview`, body),
  addTask: (body: BreakerRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
