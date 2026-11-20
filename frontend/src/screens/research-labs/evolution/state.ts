import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { DEFAULT_SCOPE } from '@/lib/scope'
import { followOtherTabs } from '@/lib/tabs'

export interface EvolutionDraft {
  region: string
  delay: number
  universe: string
  seedIds: string[]
  cores: number | null
  simulations: number | null
  population: number | null
  mutationRate: number
  keepDecay: boolean
  neutralizations: string[]
  autoJobId: string | null
  appliedJobId: string | null
}

export const useEvolutionLab = create<EvolutionDraft>()(
  persist(
    (): EvolutionDraft => ({
      region: DEFAULT_SCOPE.region,
      delay: DEFAULT_SCOPE.delay,
      universe: DEFAULT_SCOPE.universe,
      seedIds: [],
      cores: null,
      simulations: null,
      population: null,
      neutralizations: [],
      mutationRate: 0.05,
      keepDecay: false,
      autoJobId: null,
      appliedJobId: null,
    }),
    {
      name: 'alpha-harness-evolution-lab',
      version: 1,
      migrate: (stored) => ({ ...(stored as EvolutionDraft), cores: null }),
    },
  ),
)
followOtherTabs(useEvolutionLab)
