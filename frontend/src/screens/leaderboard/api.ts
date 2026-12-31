import type { components } from '@/api/generated'
import { http, qs } from '@/api/http'

type Schemas = components['schemas']

export type Board = Schemas['Board']
export type BoardColumn = Schemas['BoardColumn']
export type BoardRow = Schemas['BoardRows']['results'][number]
export type Mark = Schemas['Mark']
export type BoardName = 'consultant' | 'genius' | 'spc' | 'competitions'

export interface RowsQuery {
  period: string | null
  grouping: string
  order?: string | undefined
  where?: string[]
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
    for (const clause of query.where ?? []) search.append('where', clause)
    return http.get<Schemas['BoardRows']>(`/api/leaderboards/${name}/rows?${search}`)
  },
  staleTime: 10 * 60 * 1000,
})

export const ownRow = (name: BoardName, period: string | null, user: string | null) =>
  rowsQuery(name, { period, grouping: 'user', where: [`user:${user ?? ''}`], limit: 1 })

export const marksQuery = (name: BoardName, period: string | null, columns: string[]) => ({
  queryKey: ['leaderboard', name, 'marks', period, columns],
  queryFn: () => {
    const search = new URLSearchParams(columns.map((c) => ['column', c]))
    if (period) search.set('period', period)
    return http.get<Record<string, Schemas['Mark']>>(`/api/leaderboards/${name}/marks?${search}`)
  },
  staleTime: 60 * 60 * 1000,
})

export const placeQuery = (
  name: BoardName,
  period: string | null,
  user: string | null,
  order: string,
) => ({
  queryKey: ['leaderboard', name, 'place', period, user, order],
  queryFn: () =>
    http.get<Schemas['Place']>(`/api/leaderboards/${name}/place${qs({ period, user, order })}`),
  staleTime: 60 * 60 * 1000,
})
