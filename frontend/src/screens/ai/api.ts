import type { components } from '@/api/generated'
import { ApiError, http, qs } from '@/api/http'
import type { ScopeBody } from '@/api/types'
import { fmt } from '@/lib/format'

type Schemas = components['schemas']

export type LLMModel = Schemas['ModelInfo']
export type LLMModels = Schemas['LLMModels']
export type LLMProvider = Schemas['LLMProvider']
export type LLMProvidersResponse = Schemas['LLMProviders']
export type LLMKey = Schemas['LLMKey']
export type LLMKeyStatus = Schemas['LLMKeyStatus']

export interface AddKeyRequest {
  key: string
  label?: string | null
  provider?: string
  daily_limit?: number | null
}

export type OfferedModels = Schemas['OfferedModels']

export interface SetModelRequest {
  provider: string
  model: string
  requests_per_minute: number
  requests_per_day: number
  reset_timezone: string
  max_prompt_tokens: number | null
}

export type KeyCheck = Schemas['KeyWorks'] | Schemas['KeyFailed']
export type PromptInfo = Schemas['PromptInfo']
export type Reasoning = Schemas['ChatOptions']['defaultReasoning']
export type ChatOptions = Schemas['ChatOptions']
export type ChatThreadSummary = Schemas['ChatThreadSummary']

export interface ChatPick {
  field: string
  why: string
  [extra: string]: unknown
}

export type ChatMessage = Omit<Schemas['ChatMessageOut'], 'meta'> & {
  meta: {
    picks?: ChatPick[]
    datasets?: string[]
    dropped?: string[]
    catalogNote?: string
    model?: string
    reasoning?: Reasoning
    tokens?: number
  }
}

export type ChatThread = Omit<Schemas['ChatThreadOut'], 'messages'> & { messages: ChatMessage[] }

export interface ChatSayRequest {
  text: string
  scope: ScopeBody
  thread_id?: number | null
  model?: string | null
  reasoning?: Reasoning
  dataset_ids?: string[]
}

export type ChatReply = Omit<Schemas['ChatReply'], 'picks'> & { picks: ChatPick[] }

export const llm = {
  providers: () => http.get<LLMProvidersResponse>('/api/llm/providers'),
  models: () => http.get<LLMModels>('/api/llm/models'),
  setModel: (body: SetModelRequest) => http.put<LLMModel>('/api/llm/models', body),
  removeModel: (provider: string, model: string) =>
    http.del<void>(`/api/llm/models${qs({ provider, model })}`),
  offered: (provider: string) =>
    http.get<OfferedModels>(`/api/llm/providers/${encodeURIComponent(provider)}/models`),
  keys: () => http.get<LLMKeyStatus>('/api/llm/keys'),
  addKey: (body: AddKeyRequest) => http.post<LLMKey>('/api/llm/keys', body),
  setEnabled: (id: number, enabled: boolean, dailyLimit?: number | null) =>
    http.put<LLMKey>(`/api/llm/keys/${id}`, {
      enabled,
      daily_limit: dailyLimit ?? undefined,
      clear_daily_limit: dailyLimit === null,
    }),
  removeKey: (id: number) => http.del<void>(`/api/llm/keys/${id}`),
  checkKey: (id: number) => http.post<KeyCheck>(`/api/llm/keys/${id}/check`),
  checkAll: () => http.post<KeyCheck[]>('/api/llm/keys/check'),
  prompts: () => http.get<Schemas['PromptList']>('/api/llm/prompts'),
}

export const chat = {
  options: () => http.get<ChatOptions>('/api/chat/options'),
  threads: (limit = 30) => http.get<ChatThreadSummary[]>(`/api/chat/threads${qs({ limit })}`),
  thread: (id: number) => http.get<ChatThread>(`/api/chat/threads/${id}`),
  deleteThread: (id: number) => http.del<void>(`/api/chat/threads/${id}`),
  say: (body: ChatSayRequest) => http.post<ChatReply>('/api/chat', body),
}

export function budgetDetail(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== 'llm_budget_exhausted') return null
  const keys = (error.body['keys'] ?? []) as { dailyRemaining?: number }[]
  const left = keys.reduce((sum, k) => sum + (k.dailyRemaining ?? 0), 0)
  return `Retry in ${fmt.duration(error.body.retryAfter)} · ${fmt.int(left)} requests left today across ${fmt.int(keys.length)} key budgets.`
}
