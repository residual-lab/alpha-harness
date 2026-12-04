import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type FieldsPlan = Schemas['FieldsPlan']
export type FieldSlot = Schemas['FieldSlot']
export type ProvenSettings = Schemas['ProvenSettings']
export type SamplerMode = 'sweep' | 'similar' | 'buckets'

export interface FieldsRequest {
  alphaId: string
  mode: SamplerMode
  k: number
  fields: string[]
  alphas: string[]
  budget: number | null
  cores: number
}

const B = '/api/tools/fields-sampler'

export const fieldsSampler = {
  preview: (body: FieldsRequest) => http.post<FieldsPlan>(`${B}/preview`, body),
  addTask: (body: FieldsRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
