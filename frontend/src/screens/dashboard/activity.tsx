import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { fmt } from '@/lib/format'
import { Empty, ErrorNotice, Panel, Segmented, Skeleton } from '@/ui/kit'
import {
  type Activity,
  type ActivityPeriod,
  type ActivityRow,
  activity,
  summary,
} from './consultant'
import { DayBars, type Series } from './day-bars'

const PERIODS = [
  ['yesterday', 'Yesterday'],
  ['current', 'Current period'],
  ['previous', 'Previous period'],
  ['ytd', 'Year to date'],
  ['total', 'Total'],
] as const

const span = (p: ActivityPeriod) =>
  p.start === p.end ? fmt.date(p.start) : `${fmt.date(p.start)} – ${fmt.date(p.end)}`

export interface PeriodColumn {
  label: string
  show: (p: ActivityPeriod) => string
}

export function PeriodTable({
  data,
  columns,
  label,
}: {
  data: Activity
  columns: PeriodColumn[]
  label: string
}) {
  return (
    <div className="overflow-x-auto">
      <table aria-label={label} className="w-full text-body-compact">
        <thead>
          <tr className="border-b border-hairline-strong text-left text-ink-subtle">
            <th className="py-1.5 pr-3 font-medium">Period</th>
            <th className="py-1.5 pr-3 font-medium">Dates</th>
            {columns.map((c) => (
              <th key={c.label} className="py-1.5 pl-3 text-right font-medium">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PERIODS.map(([key, name]) => {
            const period = data[key]
            return (
              period && (
                <tr key={key} className="border-b border-hairline-subtle last:border-b-0">
                  <td className="py-1.5 pr-3 whitespace-nowrap text-ink">{name}</td>
                  <td className="py-1.5 pr-3 text-ink-subtle">{span(period)}</td>
                  {columns.map((c) => (
                    <td key={c.label} className="num py-1.5 pl-3 text-right text-ink">
                      {c.show(period)}
                    </td>
                  ))}
                </tr>
              )
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const COUNT: Series<ActivityRow>[] = [
  { key: 'value', label: 'Count', fill: 'bg-status-running', value: (r) => r.value },
]

type Range = 'quarter' | 'all'
const RANGES: { value: Range; label: string }[] = [
  { value: 'quarter', label: 'Quarter' },
  { value: 'all', label: 'All' },
]

export function ActivityPanel({
  name,
  title,
}: {
  name: 'simulations' | 'submissions'
  title: string
}) {
  const query = useQuery(activity(name))
  const quarter = useQuery(summary).data?.performance?.current?.quarter
  const [range, setRange] = useState<Range>('quarter')
  const data = query.data
  const first = data?.rows[0]?.date
  const end = data?.total?.end
  const start = range === 'quarter' && quarter ? quarter.startDate.slice(0, 10) : first
  const begun = Boolean(start && end && start <= end)
  return (
    <Panel
      title={title}
      actions={
        quarter && <Segmented label="Range" value={range} onChange={setRange} items={RANGES} />
      }
      bodyClassName="flex flex-col gap-4"
    >
      {query.isPending ? (
        <Skeleton className="h-64" label={`Loading ${title}`} />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title={`${title} could not load`} />
      ) : !data || !start || !end ? (
        <Empty title="Nothing recorded yet" />
      ) : (
        <>
          {begun ? (
            <DayBars
              label={title}
              rows={data.rows}
              start={start}
              end={end}
              series={COUNT}
              show={fmt.int}
            />
          ) : (
            <Empty title={`Nothing recorded in ${quarter?.name ?? 'this quarter'} yet`} />
          )}
          <PeriodTable
            data={data}
            label={`${title} by period`}
            columns={[{ label: 'Alphas', show: (p) => fmt.int(p.value) }]}
          />
        </>
      )}
    </Panel>
  )
}
