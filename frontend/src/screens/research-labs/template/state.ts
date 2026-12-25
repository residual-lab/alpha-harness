import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import {
  DEFAULT_DECAY,
  DEFAULT_NAN_HANDLING,
  DEFAULT_PASTEURIZATION,
  DEFAULT_TRUNCATION,
  TEST_PERIOD_YEARS,
} from '@/api/platform'
import { DEFAULT_SCOPE } from '@/lib/scope'
import { followOtherTabs } from '@/lib/tabs'
import type { Investability, VariableDef } from './api'

export interface TemplateDraft {
  region: string
  delay: number
  text: string
  multiple: boolean
  batchText: string
  batchVariables: Record<string, VariableDef>
  batchCores: number | null
  variables: Record<string, VariableDef>
  universes: string[]
  neutralizations: string[]
  investability: Investability[]
  decay: string
  truncation: string
  pasteurization: 'ON' | 'OFF'
  nanHandling: 'ON' | 'OFF'
  testYears: string
  testMonths: string
  cores: number | null
  simulations: number | null
  templateId: number | null
  name: string
  dirty: boolean
  opened: { text: string; variables: Record<string, VariableDef> }
  picking: string | null
  view: 'code' | 'blocks'
}

interface Actions {
  open: (
    templateId: number | null,
    name: string,
    text: string,
    variables: Record<string, VariableDef>,
  ) => void
  write: (text: string) => void
  define: (name: string, variable: VariableDef | null) => void
  saved: (templateId: number, name: string) => void
}

const DRAFT: TemplateDraft = {
  region: DEFAULT_SCOPE.region,
  delay: DEFAULT_SCOPE.delay,
  text: '',
  multiple: false,
  batchText: '',
  batchVariables: {},
  batchCores: null,
  variables: {},
  universes: [],
  neutralizations: [],
  investability: [],
  decay: String(DEFAULT_DECAY),
  truncation: String(DEFAULT_TRUNCATION),
  pasteurization: DEFAULT_PASTEURIZATION,
  nanHandling: DEFAULT_NAN_HANDLING,
  testYears: String(TEST_PERIOD_YEARS),
  testMonths: '0',
  cores: null,
  simulations: null,
  templateId: null,
  name: '',
  dirty: false,
  opened: { text: '', variables: {} },
  picking: null,
  view: 'code',
}

function whole(variables: Record<string, VariableDef> | undefined): Record<string, VariableDef> {
  return Object.fromEntries(
    Object.entries(variables ?? {}).map(([name, v]) => [
      name,
      v.kind === 'fields'
        ? { ...v, dataset_ids: v.dataset_ids ?? [] }
        : { ...v, values: v.values ?? '' },
    ]),
  )
}

export const useTemplateLab = create<TemplateDraft & Actions>()(
  persist(
    (set) => ({
      ...DRAFT,
      open: (templateId, name, text, variables) =>
        set({
          multiple: false,
          templateId,
          name,
          text,
          variables,
          dirty: false,
          opened: { text, variables },
        }),
      write: (text) => set({ text, dirty: true }),
      define: (name, variable) =>
        set((s) => {
          const variables = { ...(s.multiple ? s.batchVariables : s.variables) }
          if (variable) variables[name] = variable
          else delete variables[name]
          return s.multiple ? { batchVariables: variables } : { variables, dirty: true }
        }),
      saved: (templateId, name) =>
        set((s) => ({
          templateId,
          name,
          dirty: false,
          opened: { text: s.text, variables: s.variables },
        })),
    }),
    {
      name: 'alpha-harness-template-lab',
      version: 4,
      migrate: (stored, version) => {
        const old = (stored ?? {}) as Partial<TemplateDraft>
        if (version === 3)
          return {
            ...DRAFT,
            ...old,
            variables: whole(old.variables),
            opened: { text: old.opened?.text ?? '', variables: whole(old.opened?.variables) },
          }
        return {
          ...DRAFT,
          region: old.region ?? DRAFT.region,
          delay: old.delay ?? DRAFT.delay,
          cores: old.cores ?? null,
          simulations: old.simulations ?? null,
        }
      },
      partialize: ({ open: _open, write: _write, define: _define, saved: _saved, ...draft }) =>
        draft,
    },
  ),
)
followOtherTabs(useTemplateLab)
