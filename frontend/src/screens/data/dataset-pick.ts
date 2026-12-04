import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { createPick } from '@/lib/pick'
import type { FieldFilterState } from '@/screens/data/state'

export type PickFrom = '/labs/search' | '/labs/template' | '/labs/power-pool'

export const useDatasetPick = createPick<PickFrom, FieldFilterState | null>(
  'alpha-harness-dataset-pick',
  '/labs/search',
)

export const useFieldPick = create<{ fields: Record<string, string> }>()(
  persist(() => ({ fields: {} }), {
    name: 'alpha-harness-field-pick',
    storage: createJSONStorage(() => sessionStorage),
  }),
)
