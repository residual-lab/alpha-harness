import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { StoreApi } from 'zustand'
import { type Preferences, preferences } from '@/api/core'
import { errorMessage, http } from '@/api/http'
import { followingOtherTab } from '@/lib/tabs'

const KEY = ['preferences']

const FALLBACK_CORES = 4

export function usePreferences() {
  return useQuery({ queryKey: KEY, queryFn: preferences.get })
}

export function useSavePreferences() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: preferences.put,
    onMutate: async (next: Preferences) => {
      await queryClient.cancelQueries({ queryKey: KEY })
      const before = queryClient.getQueryData<Preferences>(KEY)
      queryClient.setQueryData(KEY, next)
      return { before }
    },
    onError: (error, _next, context) => {
      if (context?.before) queryClient.setQueryData(KEY, context.before)
      toast.error('That setting was not saved', { description: errorMessage(error) })
    },
    onSuccess: (saved) => queryClient.setQueryData(KEY, saved),
  })
}

export function useCores(chosen: number | null): number {
  const saved = usePreferences()
  return chosen ?? saved.data?.defaultCores ?? FALLBACK_CORES
}

export function keepInHarness<T extends object>(store: StoreApi<T>, path: string, what: string) {
  let read = false
  let saving = false
  let again = false
  const save = async (): Promise<void> => {
    if (saving) {
      again = true
      return
    }
    saving = true
    try {
      await http.put(path, store.getState())
    } catch (error) {
      toast.error(`Your own ${what} were not saved`, { id: path, description: errorMessage(error) })
    }
    saving = false
    if (again) {
      again = false
      await save()
    }
  }
  store.subscribe(() => {
    if (read && !followingOtherTab()) void save()
  })
  return function useKept() {
    return useQuery({
      queryKey: ['kept', path],
      queryFn: async () => {
        const kept = await http.get<Partial<T> | null>(path)
        read = false
        if (kept) store.setState(kept)
        // Only a copy with something in it: an empty one must not stand in for another
        // browser's that has yet to be read.
        else if (Object.values(store.getState()).some((v) => Array.isArray(v) && v.length > 0))
          await http.put(path, store.getState())
        read = true
        return true
      },
      staleTime: Number.POSITIVE_INFINITY,
    })
  }
}
