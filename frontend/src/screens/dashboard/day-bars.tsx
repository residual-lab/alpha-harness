import { type PointerEvent, useMemo, useState } from 'react'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'

export interface Series<T> {
  key: string
  label: string
  fill: string
  value: (row: T) => number
}

const DAY_MS = 86_400_000

function daysBetween(start: string, end: string): string[] {
  const days: string[] = []
  for (let t = Date.parse(start); t <= Date.parse(end); t += DAY_MS)
    days.push(new Date(t).toISOString().slice(0, 10))
  return days
}

/** One bar per calendar day, empty days included, so a gap in the record looks like one. */
export function DayBars<T extends { date: string }>({
  label,
  rows,
  start,
  end,
  series,
  show,
}: {
  label: string
  rows: T[]
  start: string
  end: string
  series: Series<T>[]
  show: (value: number) => string
}) {
  const [hovered, setHovered] = useState<number | null>(null)
  const days = useMemo(() => {
    const byDate = new Map(rows.map((r) => [r.date, r]))
    return daysBetween(start, end).map((date) => {
      const row = byDate.get(date)
      const parts = series.map((s) => (row ? s.value(row) : 0))
      return { date, parts, total: parts.reduce((a, b) => a + b, 0) }
    })
  }, [rows, start, end, series])
  const peak = Math.max(...days.map((d) => d.total), 0)
  const months = days.flatMap((d, i) =>
    d.date.endsWith('-01') || i === 0 ? [{ i, date: d.date }] : [],
  )
  const labelled = months.filter((m, k) => (months[k + 1]?.i ?? days.length) - m.i > 12)
  const day = hovered === null ? null : days[hovered]

  const follow = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const i = Math.floor(((e.clientX - box.left) / box.width) * days.length)
    setHovered(Math.min(days.length - 1, Math.max(0, i)))
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-4 text-body-compact text-ink-subtle">
        <span className="flex gap-3">
          {series.length > 1 &&
            series.map((s) => (
              <span key={s.key} className="flex items-center gap-1.5">
                <span aria-hidden className={cn('size-2 rounded-xs', s.fill)} />
                {s.label}
              </span>
            ))}
        </span>
        <span>
          {day ? (
            <>
              {fmt.date(day.date)} · <span className="num text-ink">{show(day.total)}</span>
              {series.length > 1 &&
                day.total > 0 &&
                ` (${series.map((s, i) => `${s.label} ${show(day.parts[i] ?? 0)}`).join(', ')})`}
            </>
          ) : (
            <>
              Busiest day <span className="num text-ink">{show(peak)}</span>
            </>
          )}
        </span>
      </div>
      <div
        role="img"
        aria-label={`${label} per day, ${fmt.date(start)} to ${fmt.date(end)}. Highest day ${show(peak)}.`}
        className="flex h-32 items-stretch border-b border-hairline-strong"
        onPointerMove={follow}
        onPointerDown={follow}
        onPointerLeave={() => setHovered(null)}
      >
        {days.map((d, i) => (
          <span
            key={d.date}
            className={cn(
              'flex min-w-0 flex-1 flex-col-reverse items-center gap-px',
              hovered === i && 'bg-surface-3',
            )}
          >
            {d.parts.map((part, k) =>
              part > 0 ? (
                <span
                  key={series[k]?.key}
                  className={cn('min-h-0.5 w-4/5 shrink-0 rounded-t-xs', series[k]?.fill)}
                  style={{ height: `${(part / peak) * 98}%` }}
                />
              ) : null,
            )}
          </span>
        ))}
      </div>
      <div aria-hidden className="relative h-4 text-caption text-ink-subtle">
        {labelled.map((m) => (
          <span key={m.date} className="absolute" style={{ left: `${(m.i / days.length) * 100}%` }}>
            {fmt.month(m.date).split(' ')[0]}
          </span>
        ))}
      </div>
    </div>
  )
}
