import type { components } from '@/api/generated'
import { http, qs } from '@/api/http'
import type { FieldFilterState } from '@/screens/data/state'

type Schemas = components['schemas']

export interface FieldsVariable {
  kind: 'fields'
  dataset_ids: string[]
  filter?: FieldFilterState | null | undefined
  vector_operators?: string[] | undefined
}

export interface ValuesVariable {
  kind: 'values'
  values: string
}

export type VariableDef = FieldsVariable | ValuesVariable

export type Investability = 'none' | 'max_trade' | 'max_position'

export const INVESTABILITY_LABELS: Record<Investability, string> = {
  none: 'None',
  max_trade: 'Max Trade',
  max_position: 'Max Position',
}

export type TemplateLabOptions = Schemas['TemplateLabOptions']
export type TemplateLabPreview = Schemas['TemplateLabPreview']
export type VariableInfo = Schemas['VariableInfo']
export type TemplateStats = Schemas['TemplateStats']
export type TemplateSummary = Omit<Schemas['TemplateSummary'], 'variables'> & {
  variables: Record<string, VariableDef>
}

export interface TemplateSettings {
  region: string
  delay: number
  variables: Record<string, VariableDef>
  universes: string[]
  neutralizations: string[]
  investability: Investability[]
  decay: number
  truncation: number
  pasteurization: 'ON' | 'OFF'
  nan_handling: 'ON' | 'OFF'
  test_period: string
  cores: number
}

export interface TemplateLabRequest extends TemplateSettings {
  template: string
  template_name: string
}

export interface TemplateBatch extends TemplateSettings {
  templates: string[]
}

export interface Sizing {
  text: string
  variables: Record<string, VariableDef>
}

export interface TemplateBody {
  name: string
  description?: string | null
  text: string
  variables: Record<string, VariableDef>
}

const B = '/api/template-lab'

export const templateLab = {
  options: (refresh = false) =>
    http.get<TemplateLabOptions>(`${B}/options${qs({ refresh: refresh || undefined })}`),
  templates: () => http.get<{ templates: TemplateSummary[] }>(`${B}/templates`),
  create: (body: TemplateBody) => http.post<TemplateSummary>(`${B}/templates`, body),
  update: (id: number, body: TemplateBody) =>
    http.put<TemplateSummary>(`${B}/templates/${id}`, body),
  remove: (id: number) => http.del<Schemas['TemplateRemoved']>(`${B}/templates/${id}`),
  stats: (body: { region: string; delay: number; templates: Sizing[] }) =>
    http.post<{ stats: TemplateStats[] }>(`${B}/stats`, body),
  preview: (body: TemplateLabRequest, signal?: AbortSignal) =>
    http.post<TemplateLabPreview>(`${B}/preview`, body, signal),
  previewBatch: (body: TemplateBatch, signal?: AbortSignal) =>
    http.post<TemplateLabPreview[]>(`${B}/batch/preview`, body, signal),
  addBatch: (body: TemplateBatch & { simulations: number; run: boolean }) =>
    http.post<Schemas['AddedTask'][]>(`${B}/batch/tasks`, body),
  addTask: (body: TemplateLabRequest & { simulations: number }) =>
    http.post<Schemas['AddedTask']>(`${B}/tasks`, body),
}
