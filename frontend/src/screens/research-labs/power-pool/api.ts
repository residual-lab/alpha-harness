import type { components } from '@/api/generated'
import { http } from '@/api/http'
import type { FieldFilterState } from '@/screens/data/state'

type Schemas = components['schemas']

export type PowerPoolOptions = Schemas['PowerPoolOptions']
export type PowerPoolPreview = Schemas['PowerPoolPreview']

export interface PowerPoolRequest {
  region: string
  delay: number
  universe: string
  dataset_ids: string[]
  field_filter?: FieldFilterState | null
  model: string | null
  only_model: boolean
  neutralizations: string[]
  universes: string[]
  cores: number
  simulations: number
  hypothesis: string
  favour_operators: string[]
}

const B = '/api/power-pool-lab'

export const powerPoolLab = {
  options: () => http.get<PowerPoolOptions>(`${B}/options`),
  preview: (body: PowerPoolRequest, signal?: AbortSignal) =>
    http.post<PowerPoolPreview>(`${B}/preview`, body, signal),
  addTask: (body: PowerPoolRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
