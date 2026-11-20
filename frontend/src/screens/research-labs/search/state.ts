import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { followOtherTabs } from '@/lib/tabs'
import { LAB_DEFAULTS, type LabDraft } from '@/screens/research-labs/lab-task'

export const useSearchLab = create<LabDraft>()(
  persist(() => LAB_DEFAULTS, {
    name: 'alpha-harness-search-lab',
    version: 2,
    migrate: (stored, version) => {
      const { decay = 0, ...draft } = stored as LabDraft & { decay?: number }
      return { ...draft, ...(version < 1 ? { cores: null } : {}), decays: String(decay) }
    },
  }),
)
followOtherTabs(useSearchLab)
