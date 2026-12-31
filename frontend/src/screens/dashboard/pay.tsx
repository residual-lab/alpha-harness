import { useQuery } from '@tanstack/react-query'
import { ChevronRightIcon } from 'lucide-react'
import { useState } from 'react'
import { DASH, fmt, isNum } from '@/lib/format'
import { Empty, ErrorNotice, Metric, Skeleton } from '@/ui/kit'
import { type PeriodColumn, PeriodTable } from './activity'
import { type ActivityRow, activity } from './consultant'
import { DayBars, type Series } from './day-bars'

const SERIES: Series<ActivityRow>[] = [
  {
    key: 'regular',
    label: 'Regular',
    fill: 'bg-status-running',
    value: (r) => r.regularAlpha ?? 0,
  },
  { key: 'super', label: 'Super', fill: 'bg-pnl-positive', value: (r) => r.superAlpha ?? 0 },
]

const money = (currency: string | null | undefined) => {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' })
  return (v: number | null | undefined) => (isNum(v) ? format.format(v) : DASH)
}

export function PayPanel() {
  const [open, setOpen] = useState(false)
  return (
    <section className="panel-highlight min-w-0 rounded-lg border border-hairline bg-surface-1">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-2 px-4 py-3 text-left text-title font-medium text-ink"
        >
          <ChevronRightIcon
            aria-hidden
            className={`size-4 shrink-0 text-ink-subtle transition-transform ${open ? 'rotate-90' : ''}`}
          />
          Pay
          {!open && (
            <span className="text-body-compact font-normal text-ink-subtle">
              Hidden until opened
            </span>
          )}
        </button>
      </h2>
      {open && (
        <div className="border-t border-hairline p-4">
          <PayDetail />
        </div>
      )}
    </section>
  )
}

function PayDetail() {
  const base = useQuery(activity('base-payment'))
  const other = useQuery(activity('other-payment'))
  if (base.isPending || other.isPending)
    return <Skeleton className="h-64" label="Loading your pay" />
  if (base.isError || other.isError)
    return <ErrorNotice error={base.error ?? other.error} title="Your pay could not load" />

  const show = money(base.data.currency)
  const showOther = money(other.data.currency)
  const paid = base.data.total?.value ?? 0
  const extra = other.data.total?.value ?? 0
  const sameCurrency = base.data.currency === other.data.currency
  const first = base.data.rows[0]?.date
  const end = base.data.total?.end
  const columns: PeriodColumn[] = [
    { label: 'Regular', show: (p) => show(p.regularAlpha) },
    { label: 'Super', show: (p) => show(p.superAlpha) },
    { label: 'Total', show: (p) => show(p.value) },
  ]
  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {sameCurrency && <Metric label="All Time" value={show(paid + extra)} />}
        <Metric label="Base Payment" value={show(paid)} />
        <Metric label="Other Payment" value={showOther(extra)} />
      </div>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[2fr_1fr]">
        <section className="flex min-w-0 flex-col gap-4">
          <h3 className="text-body font-medium text-ink">Base Payment</h3>
          {first && end ? (
            <DayBars
              label="Base payment"
              rows={base.data.rows}
              start={first}
              end={end}
              series={SERIES}
              show={show}
            />
          ) : (
            <Empty title="No base payment yet" />
          )}
          <PeriodTable data={base.data} label="Base payment by period" columns={columns} />
        </section>
        <section className="flex min-w-0 flex-col gap-2">
          <h3 className="text-body font-medium text-ink">Other Payment</h3>
          {other.data.rows.length === 0 && (
            <p className="text-body-compact text-ink-subtle">None yet.</p>
          )}
          {other.data.rows.map((r, i) => (
            <div
              key={`${r.date}-${i}`}
              className="flex items-baseline gap-3 border-b border-hairline-subtle py-1.5 text-body-compact"
            >
              <span className="min-w-0 flex-1 break-words text-ink">{r.type ?? 'Payment'}</span>
              <span className="text-ink-subtle">{fmt.date(r.date)}</span>
              <span className="num text-ink">{showOther(r.value)}</span>
            </div>
          ))}
        </section>
      </div>
    </div>
  )
}
