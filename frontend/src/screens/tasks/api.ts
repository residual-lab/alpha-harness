import type { components } from '@/api/generated'
import { http, qs } from '@/api/http'

type Schemas = components['schemas']

export type TaskStatus = Schemas['StudyStatus']
export type LabTask = Schemas['LabTask']
export type LabTasks = Schemas['LabTasks']
export type RankedAlpha = Omit<Schemas['RankedAlpha'], 'settings'> & {
  settings: { universe?: string; neutralization?: string; [key: string]: unknown } | null
}

export type TaskAlpha = Omit<Schemas['TaskAlpha'], 'settings'> & {
  settings: RankedAlpha['settings']
}

export type PowerPoolCorrelation = Schemas['PowerPoolCorrelation']
export type PowerPoolRow = Schemas['PowerPoolRow']

const B = '/api/lab-tasks'

export const TOP_LIMIT = 5000

export const labTasks = {
  list: () => http.get<LabTasks>(B),
  runAll: () => http.post<LabTasks>(`${B}/run-all`),
  run: (id: number, retryResources?: number) =>
    http.post<LabTask>(`${B}/${id}/run${qs({ retryResources })}`),
  pause: (id: number) => http.post<LabTask>(`${B}/${id}/pause`),
  stop: (id: number) => http.post<LabTask>(`${B}/${id}/stop`),
  rename: (id: number, name: string) => http.put<LabTask>(`${B}/${id}/name`, { name }),
  change: (id: number, body: { cores?: number; simulations?: number }) =>
    http.patch<LabTask>(`${B}/${id}`, body),
  remove: (id: number) => http.del<Schemas['TaskRemoved']>(`${B}/${id}`),
  top: (id: number, limit = 50) => http.get<RankedAlpha[]>(`${B}/${id}/top${qs({ limit })}`),
  submittable: () => http.get<TaskAlpha[]>(`${B}/submittable`),
  powerPoolFor: (alphaIds: string[]) =>
    http.post<PowerPoolCorrelation>(`${B}/power-pool-correlation`, { alphaIds }),
  powerPoolOrder: (alphaIds: string[]) =>
    http.post<Schemas['SubmissionOrder']>(`${B}/power-pool-order`, { alphaIds }),
  powerPoolWorkflow: (alphaIds: string[]) =>
    http.post<Schemas['WorkflowStarted']>(`${B}/power-pool-workflow`, { alphaIds }),
  prodCorrelation: (alphaIds: string[]) =>
    http.post<Schemas['WorkflowStarted']>(`${B}/prod-correlation`, { alphaIds }),
  stopProdCorrelation: () => http.post<void>(`${B}/prod-correlation/stop`),
  stopPowerPoolWorkflow: () => http.post<void>(`${B}/power-pool-workflow/stop`),
}
