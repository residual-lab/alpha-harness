import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type RemixPreview = Schemas['RemixPreview']

export interface RemixRequest {
  alpha_id: string
  axes: string[]
  tiers: string[]
  promote_below: number
  model: string | null
  only_model: boolean
  idea: string
  cores: number
  simulations: number
}

const B = '/api/remix-lab'

export const remixLab = {
  preview: (body: RemixRequest, signal?: AbortSignal) =>
    http.post<RemixPreview>(`${B}/preview`, body, signal),
  addTask: (body: RemixRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
