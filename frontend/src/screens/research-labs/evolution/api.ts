import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type EvolutionOptions = Schemas['EvolutionOptions']
export type SeedRow = Schemas['SeedRow']
export type SeedReason = Schemas['SeedReason']
export type EvolutionPreview = Schemas['EvolutionPreview']
export type AutoSeedsJob = Schemas['AutoSeedsJob']

export interface EvolutionRequest {
  region: string
  delay: number
  universe: string
  alpha_ids: string[]
  neutralizations: string[]
  cores: number
  population: number | null
  mutation_rate: number
  keep_decay: boolean
  simulations?: number
}

const B = '/api/evolution-lab'

export const evolutionLab = {
  options: () => http.get<EvolutionOptions>(`${B}/options`),
  preview: (body: EvolutionRequest, signal?: AbortSignal) =>
    http.post<EvolutionPreview>(`${B}/preview`, body, signal),
  autoSeeds: (body: { region: string; delay: number; universe: string; count: number }) =>
    http.post<Schemas['AutoSeedsStarted']>(`${B}/seeds/auto`, body),
  autoSeedsJob: (jobId: string) =>
    http.get<AutoSeedsJob>(`${B}/seeds/auto/${encodeURIComponent(jobId)}`),
  addTask: (body: EvolutionRequest & { simulations: number }) =>
    http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
