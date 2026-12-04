import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { SimulationRow, SyncRun, TasksSummary } from '@/api/types'
import { buildCores } from './matrix'
import { telemetry } from './ws'

let coreAssignment: ReadonlyMap<number, number> = new Map()

type Built = ReturnType<typeof buildCores>
let lastBuilt: {
  active: SimulationRow[] | null | undefined
  slots: number
  maxBatch: number
  from: ReadonlyMap<number, number>
  built: Built
} | null = null

function coresFor(
  active: SimulationRow[] | null | undefined,
  slots: number,
  maxBatch: number,
): Built {
  const last = lastBuilt
  if (
    last &&
    last.active === active &&
    last.slots === slots &&
    last.maxBatch === maxBatch &&
    last.from === coreAssignment
  )
    return last.built
  const built = buildCores(active ?? [], slots, maxBatch, coreAssignment)
  lastBuilt = { active, slots, maxBatch, from: coreAssignment, built }
  return built
}

export function useCores(
  active: SimulationRow[] | null | undefined,
  slots: number,
  maxBatch: number,
) {
  const built = useMemo(() => coresFor(active, slots, maxBatch), [active, slots, maxBatch])
  useEffect(() => {
    coreAssignment = built.assignment
  }, [built])
  return built
}

interface Live {
  connected: boolean
  simulations: SimulationRow[] | null
  tasks: TasksSummary | null
  sync: SyncRun | null
}

export const useLive = create<Live>(() => ({
  connected: false,
  simulations: null,
  tasks: null,
  sync: null,
}))

telemetry.onStatus((connected) =>
  useLive.setState(connected ? { connected } : { connected, simulations: null, tasks: null }),
)
telemetry.subscribe('simulations', (payload) => {
  if (Array.isArray(payload)) useLive.setState({ simulations: payload as SimulationRow[] })
})
telemetry.subscribe('tasks', (payload) => useLive.setState({ tasks: payload as TasksSummary }))
telemetry.subscribe('sync', (payload) => useLive.setState({ sync: payload as SyncRun }))
