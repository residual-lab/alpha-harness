import type { components } from '@/api/generated'
import { http } from '@/api/http'

type Schemas = components['schemas']

export type Board = Schemas['Board']
export type BoardColumn = Schemas['BoardColumn']
export type BoardRow = Schemas['BoardRows']['results'][number]
export type BoardName = 'consultant' | 'genius' | 'spc' | 'competitions'

export interface RowsQuery {
  period: string | null
  grouping: string
  order?: string | undefined
  filters?: Record<string, string>
  limit: number
  offset?: number
}

export const boardQuery = (name: BoardName, period: string | null) => ({
  queryKey: ['leaderboard', name, 'board', period],
  queryFn: () => {
    const search = period ? `?${new URLSearchParams({ period })}` : ''
    return http.get<Board>(`/api/leaderboards/${name}${search}`)
  },
  staleTime: 10 * 60 * 1000,
})

export const rowsQuery = (name: BoardName, query: RowsQuery) => ({
  queryKey: ['leaderboard', name, 'rows', query],
  queryFn: () => {
    const search = new URLSearchParams({
      grouping: query.grouping,
      limit: String(query.limit),
      offset: String(query.offset ?? 0),
    })
    if (query.period) search.set('period', query.period)
    if (query.order) search.set('order', query.order)
    for (const [key, value] of Object.entries(query.filters ?? {}))
      search.append('where', `${key}:${value}`)
    return http.get<Schemas['BoardRows']>(`/api/leaderboards/${name}/rows?${search}`)
  },
  staleTime: 10 * 60 * 1000,
})

export const ownRow = (name: BoardName, period: string | null, user: string | null) =>
  rowsQuery(name, { period, grouping: 'user', filters: { user: user ?? '' }, limit: 1 })
