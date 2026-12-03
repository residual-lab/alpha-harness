import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type PastePlan = Schemas['PastePlan']
export type PastedAlpha = Schemas['PastedAlpha']
export type PasteDraft = Schemas['PasteDraft']
export type ReadAlphas = Schemas['ReadAlphas']

export interface PasteFill {
  region: string | null
  delay: number | null
  universe: string | null
  neutralization: string | null
  decay: number | null
  truncation: number | null
  draws: number
  everywhere: boolean
}

export interface PasteRequest {
  alphas: PasteDraft[]
  fill: PasteFill
  cores: number
  seed: number
  source: string
}

const B = '/api/tools/paste-alphas'

export const pasteAlphas = {
  read: (body: { text: string; model: string | null }) => http.post<ReadAlphas>(`${B}/read`, body),
  preview: (body: PasteRequest, signal?: AbortSignal) =>
    http.post<PastePlan>(`${B}/preview`, body, signal),
  addTask: (body: PasteRequest) => http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
  copy: (taskId: number) => http.post<Schemas['PasteResults']>(`${B}/tasks/${taskId}/copy`, {}),
}
