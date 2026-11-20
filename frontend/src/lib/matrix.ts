import { GLB_REGION, GLB_SLOTS, RA_SLOTS } from '@/api/platform'
import type { SimulationRow } from '@/api/types'

export type CellState = 'RUNNING' | 'PENDING' | 'EMPTY'

export interface Cell {
  row: SimulationRow | null
  state: CellState
}

export interface Core {
  holder: SimulationRow
  cells: Cell[]
  start: number
  span: number
}

const cellState = (status: SimulationRow['status']): CellState =>
  status === 'RUNNING' ? 'RUNNING' : 'PENDING'

export const EMPTY: Cell = { row: null, state: 'EMPTY' }

export function assignCores(
  holders: { id: number; cost: number }[],
  previous: ReadonlyMap<number, number>,
  slots: number,
): Map<number, number> {
  const next = new Map<number, number>()
  const taken = Array.from({ length: slots }, () => false)
  const fits = (start: number, cost: number) =>
    start + cost <= slots && taken.slice(start, start + cost).every((t) => !t)
  const take = (id: number, start: number, cost: number) => {
    next.set(id, start)
    for (let i = start; i < start + cost; i++) taken[i] = true
  }
  for (const { id, cost } of holders) {
    const start = previous.get(id)
    if (start !== undefined && fits(start, cost)) take(id, start, cost)
  }
  for (const { id, cost } of holders) {
    if (next.has(id)) continue
    const start = taken.findIndex((_, i) => fits(i, cost))
    if (start !== -1) take(id, start, cost)
  }
  const fitsAll = holders.reduce((n, h) => n + h.cost, 0) <= slots
  if (next.size < holders.length && previous.size > 0 && fitsAll)
    return assignCores(holders, new Map(), slots)
  return next
}

export function coreCost(row: { region?: string | null; simType?: string | null }): number {
  if (row.simType === 'REGION_AGNOSTIC' || row.simType === 'RA_PARENT') return RA_SLOTS
  return row.region === GLB_REGION ? GLB_SLOTS : 1
}

export interface CoreBlock {
  holder: SimulationRow | null
  core: Core | null
  span: number
  start: number
}

export function coreBlocks(cores: Core[], slots: number): CoreBlock[] {
  const byStart = new Map(cores.map((core) => [core.start, core]))
  const blocks: CoreBlock[] = []
  for (let i = 0; i < slots; ) {
    const core = byStart.get(i)
    blocks.push(
      core
        ? { holder: core.holder, core, span: core.span, start: i }
        : { holder: null, core: null, span: 1, start: i },
    )
    i += core?.span ?? 1
  }
  return blocks
}

export const blockLabel = (block: CoreBlock): string =>
  block.span === 1 ? `C${block.start + 1}` : `C${block.start + 1}\u2013C${block.start + block.span}`

export function buildCores(
  active: SimulationRow[],
  slots: number,
  maxBatch: number,
  previous: ReadonlyMap<number, number> = new Map(),
): { cores: Core[]; overflow: number; assignment: Map<number, number> } {
  const live = active.filter((r) => r.status === 'PENDING' || r.status === 'RUNNING')
  const parents = live.filter((r) => r.isBatch)
  const liveParents = new Set(parents.map((p) => p.id))
  const children = new Map<number, SimulationRow[]>()
  const standalones: SimulationRow[] = []
  const adopt = (parentId: number, row: SimulationRow) => {
    const siblings = children.get(parentId)
    if (siblings) siblings.push(row)
    else children.set(parentId, [row])
  }

  for (const row of live) {
    if (row.isBatch) continue
    if (row.parentId == null) standalones.push(row)
    else if (liveParents.has(row.parentId)) adopt(row.parentId, row)
  }

  const holders = [...parents, ...standalones].sort((a, b) => a.id - b.id)
  const assignment = assignCores(
    holders.map((h) => ({ id: h.id, cost: coreCost(h) })),
    previous,
    slots,
  )

  const cores = holders.flatMap((holder): Core[] => {
    const start = assignment.get(holder.id)
    if (start === undefined) return []
    const alphas = holder.isBatch
      ? (children.get(holder.id) ?? []).sort((a, b) => a.id - b.id)
      : [holder]
    return [
      {
        holder,
        start,
        span: coreCost(holder),
        cells: Array.from({ length: maxBatch }, (_, j): Cell => {
          const row = alphas[j]
          return row ? { row, state: cellState(row.status) } : EMPTY
        }),
      },
    ]
  })
  return {
    cores,
    overflow: Math.max(0, holders.length - assignment.size),
    assignment,
  }
}
