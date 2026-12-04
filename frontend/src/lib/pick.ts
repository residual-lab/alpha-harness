import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { Scope } from '@/api/types'

export interface PickResult<From, Extra = never> {
  scope: Scope
  ids: string[]
  from: From
  extra?: Extra | undefined
}

interface Pick<From, Extra> {
  active: boolean
  scope: Scope | null
  ids: string[]
  byMarket: Record<string, string[]>
  from: From
  result: PickResult<From, Extra> | null
  start: (scope: Scope, ids: string[], from: From) => void
  finish: (extra?: Extra) => void
  cancel: () => void
  follow: (scope: Scope) => void
  take: (from: From) => PickResult<From, Extra> | null
}

export function createPick<From extends string, Extra = never>(name: string, first: From) {
  return create<Pick<From, Extra>>()(
    persist(
      (set, get) => ({
        active: false,
        scope: null,
        ids: [],
        byMarket: {},
        from: first,
        result: null,
        start: (scope, ids, from) =>
          set({ active: true, scope, ids, byMarket: {}, from, result: null }),
        finish: (extra) => {
          const { scope, ids, from } = get()
          set({
            active: false,
            scope: null,
            ids: [],
            byMarket: {},
            result: scope ? { scope, ids, from, extra } : null,
          })
        },
        cancel: () => set({ active: false, scope: null, ids: [], byMarket: {}, result: null }),
        follow: (scope) => {
          const { scope: current, ids, byMarket } = get()
          const market = `${scope.region}|${scope.delay}`
          const left = current && `${current.region}|${current.delay}`
          if (left === market) {
            set({ scope })
            return
          }
          const kept = left ? { ...byMarket, [left]: ids } : byMarket
          set({ scope, ids: kept[market] ?? [], byMarket: kept })
        },
        take: (from) => {
          const result = get().result
          if (!result || (result.from ?? first) !== from) return null
          set({ result: null })
          return result
        },
      }),
      { name, storage: createJSONStorage(() => sessionStorage) },
    ),
  )
}
