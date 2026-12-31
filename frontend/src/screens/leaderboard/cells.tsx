import { ArrowDownIcon, ArrowUpIcon } from 'lucide-react'
import { cn } from '@/lib/cn'
import { DASH, fmt, isNum } from '@/lib/format'
import { Badge, cutoffTone, signTone, TEXT_TONE, type Tone } from '@/ui/kit'
import type { Column } from '@/ui/table'
import type { BoardColumn, BoardRow } from './api'

export type Entry = BoardRow & { key: string; place: number | null; mine: boolean }

const NUMERIC = new Set(['integer', 'decimal'])
const WIDTHS: Record<string, string> = {
  rank: '76px',
  user: '132px',
  country: 'minmax(132px,1fr)',
  university: 'minmax(260px,2fr)',
}

/** Figures where less is better, so the top of the board is no goal. */
export const LOWER_IS_BETTER = new Set([
  'rank',
  'operatorAvg',
  'fieldAvg',
  'meanProdCorrelation',
  'meanSelfCorrelation',
  'superAlphaMeanProdCorrelation',
  'superAlphaMeanSelfCorrelation',
])

export const isFigure = (column: BoardColumn | undefined): column is BoardColumn =>
  column !== undefined && NUMERIC.has(column.type)

export const showFigure = (column: BoardColumn, value: unknown): string =>
  !isNum(value)
    ? DASH
    : column.type === 'decimal'
      ? fmt.ratio(value, column.rounding ?? 2)
      : fmt.int(value)

export function toneOf(column: BoardColumn, value: number): Tone {
  if (column.name === 'dailyRankChange' || column.name.includes('PNL')) return signTone(value)
  if (column.name.startsWith('combined') || column.name.endsWith('IR')) return cutoffTone(value)
  return 'neutral'
}

export const labelOf = (column: BoardColumn, value: unknown): string => {
  const text = Array.isArray(value) ? value.join(', ') : value == null ? '' : String(value)
  return (column.choices?.find((c) => c.value === text)?.label ?? text).trim() || DASH
}

const MEDAL: Record<number, string> = {
  1: 'bg-ink text-canvas',
  2: 'bg-ink-subtle text-canvas',
  3: 'bg-surface-4 text-ink',
}

function Rank({ value }: { value: unknown }) {
  const medal = isNum(value) ? MEDAL[value] : undefined
  return (
    <span
      className={cn(
        'num',
        medal && 'inline-flex size-5 items-center justify-center rounded-xs font-semibold',
        medal,
      )}
    >
      {isNum(value) ? fmt.int(value) : DASH}
    </span>
  )
}

export function RankChange({ value }: { value: number }) {
  if (value === 0) return <span className="num text-ink-subtle">0</span>
  const Arrow = value > 0 ? ArrowUpIcon : ArrowDownIcon
  return (
    <span className={cn('num inline-flex items-center gap-0.5', TEXT_TONE[signTone(value)])}>
      <Arrow className="size-3" aria-hidden />
      {value > 0 ? '+' : ''}
      {fmt.int(value)}
    </span>
  )
}

const LEVELS = ['GOLD', 'EXPERT', 'MASTER', 'GRANDMASTER']

function Level({ value }: { value: string }) {
  const step = LEVELS.indexOf(value) + 1
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className="flex gap-0.5">
        {LEVELS.map((level, i) => (
          <span
            key={level}
            className={cn('h-2.5 w-1 rounded-xs', i < step ? 'bg-ink-muted' : 'bg-surface-4')}
          />
        ))}
      </span>
      {value.charAt(0) + value.slice(1).toLowerCase()}
    </span>
  )
}

export const placeColumn: Column<Entry> = {
  key: 'place',
  header: '#',
  width: '76px',
  align: 'right',
  cell: (row) => <span className="num text-ink-subtle">{fmt.int(row.place)}</span>,
}

export function columnOf(
  column: BoardColumn,
  { pinned, peak }: { pinned: boolean; peak: number },
): Column<Entry> {
  return {
    key: column.name,
    header: <span title={column.description ?? undefined}>{column.label}</span>,
    width: WIDTHS[column.name] ?? 'minmax(124px,1fr)',
    align: isFigure(column) ? 'right' : 'left',
    sortable: column.name !== 'extras',
    pinned: pinned && column.name !== 'university',
    cell: (row) => <Cell column={column} row={row} peak={peak} />,
  }
}

function Cell({ column, row, peak }: { column: BoardColumn; row: Entry; peak: number }) {
  const value = row[column.name]
  if (column.name === 'rank') return <Rank value={value} />
  if (column.name === 'user')
    return (
      <span className="flex items-center gap-2">
        <span className="num text-ink">{String(value ?? DASH)}</span>
        {row.mine && <Badge>You</Badge>}
      </span>
    )
  if (isNum(value)) {
    if (column.name === 'dailyRankChange') return <RankChange value={value} />
    const figure = (
      <span className={cn('num', TEXT_TONE[toneOf(column, value)])}>
        {showFigure(column, value)}
      </span>
    )
    if (peak === 0) return figure
    return (
      <span className="relative flex h-6 w-full items-center justify-end">
        <span
          aria-hidden
          className={cn(
            'absolute inset-y-0 -right-1.5 rounded-xs',
            value < 0 ? 'bg-pnl-negative-tint' : 'bg-surface-4',
          )}
          style={{ width: `${Math.min(100, (Math.abs(value) / peak) * 100)}%` }}
        />
        <span className="relative">{figure}</span>
      </span>
    )
  }
  if (typeof value === 'string' && LEVELS.includes(value)) return <Level value={value} />
  const label = labelOf(column, value)
  return (
    <span className="truncate" title={label}>
      {label}
    </span>
  )
}

/** Whether `a` beats `b`, or null when they tie or either is missing. */
export function beats(column: BoardColumn, a: unknown, b: unknown): boolean | null {
  if (!isNum(a) || !isNum(b) || a === b) return null
  return LOWER_IS_BETTER.has(column.name) ? a < b : a > b
}
