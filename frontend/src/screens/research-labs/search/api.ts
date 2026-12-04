import type { components } from '@/api/generated'
import { http } from '@/api/http'
import type { FieldFilterState } from '@/screens/data/state'

type Schemas = components['schemas']

export type SearchLabRequest = Omit<Schemas['SearchRequest'], 'simulations' | 'field_filter'> & {
  field_filter?: FieldFilterState | null
  simulations?: number
}

export type SearchLabOptions = Schemas['Options']
export type SearchLabPreview = Schemas['Preview']

const B = '/api/search-lab'

export const searchLab = {
  options: () => http.get<SearchLabOptions>(`${B}/options`),
  preview: (body: SearchLabRequest, signal?: AbortSignal) =>
    http.post<SearchLabPreview>(`${B}/preview`, body, signal),
  addTask: (body: SearchLabRequest & { simulations: number }) =>
    http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
