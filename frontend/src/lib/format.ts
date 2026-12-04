import { PLATFORM_TIMEZONE } from '@/api/platform'

export const DASH = '—'

export const isNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const INT = new Intl.NumberFormat('en-US')
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const DAY = { month: 'short', day: 'numeric', year: 'numeric' } as const
const DATE = new Intl.DateTimeFormat('en-US', DAY)
const DATE_UTC = new Intl.DateTimeFormat('en-US', { ...DAY, timeZone: 'UTC' })
const PLATFORM_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: PLATFORM_TIMEZONE })
const MONTH_UTC = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})
const DATE_TIME = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export function moment(iso: string | null | undefined): Date | null {
  if (!iso) return null
  const parsed = new Date(normaliseIso(iso))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

const fixed = (v: number, digits: number) => {
  const text = v.toFixed(digits)
  return /^-[0.]+$/.test(text) ? text.slice(1) : text
}

export const fmt = {
  int: (v: number | null | undefined) => (isNum(v) ? INT.format(Math.round(v)) : DASH),
  ratio: (v: number | null | undefined, digits = 2) => (isNum(v) ? fixed(v, digits) : DASH),
  pct: (v: number | null | undefined, digits = 1) =>
    isNum(v) ? `${fixed(v * 100, digits)}%` : DASH,
  bps: (v: number | null | undefined, digits = 1) =>
    isNum(v) ? `${fixed(v * 10_000, digits)} bps` : DASH,
  compact: (v: number | null | undefined) => (isNum(v) ? COMPACT.format(v) : DASH),
  duration: (seconds: number | null | undefined) => {
    if (!isNum(seconds) || seconds < 0) return DASH
    const s = Math.floor(seconds)
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
    if (m > 0) return `${m}m ${String(s % 60).padStart(2, '0')}s`
    return `${s}s`
  },
  countdown: (seconds: number | null | undefined) => {
    if (!isNum(seconds)) return DASH
    const s = Math.max(0, Math.floor(seconds))
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
  },
  date: (iso: string | null | undefined) => {
    const at = moment(iso)
    if (!at) return DASH
    return ((iso?.length ?? 0) <= 10 ? DATE_UTC : DATE).format(at)
  },
  platformDay: (iso: string | null | undefined) => {
    const at = moment(iso)
    return at ? PLATFORM_DAY.format(at) : DASH
  },
  month: (iso: string | null | undefined) => {
    const at = moment(iso)
    return at ? MONTH_UTC.format(at) : DASH
  },
  dateTime: (iso: string | null | undefined) => {
    const at = moment(iso)
    return at ? DATE_TIME.format(at) : DASH
  },
  ago: (iso: string | null | undefined) => {
    const at = moment(iso)
    if (!at) return DASH
    const seconds = (Date.now() - at.getTime()) / 1000
    if (seconds < 60) return 'just now'
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
    if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`
    return `${Math.floor(seconds / 86_400)} d ago`
  },
}

type Figure = (v: number | null | undefined) => string

export const CORE_METRICS: Record<
  'sharpe' | 'turnover' | 'fitness' | 'returns' | 'drawdown' | 'margin',
  { label: string; show: Figure }
> = {
  sharpe: { label: 'Sharpe', show: (v) => fmt.ratio(v) },
  turnover: { label: 'Turnover', show: (v) => fmt.pct(v, 2) },
  fitness: { label: 'Fitness', show: (v) => fmt.ratio(v) },
  returns: { label: 'Returns', show: (v) => fmt.pct(v, 2) },
  drawdown: { label: 'Drawdown', show: (v) => fmt.pct(v, 2) },
  margin: { label: 'Margin', show: (v) => fmt.bps(v, 2) },
}

export const CORE_ORDER = [
  'sharpe',
  'turnover',
  'fitness',
  'returns',
  'drawdown',
  'margin',
] as const

export function secondsSince(iso: string | null | undefined, now = Date.now()): number | null {
  const at = moment(iso)
  return at ? Math.max(0, (now - at.getTime()) / 1000) : null
}

function normaliseIso(iso: string): string {
  return /[zZ]|[+-]\d\d:?\d\d$/.test(iso) || iso.length <= 10 ? iso : `${iso}Z`
}
