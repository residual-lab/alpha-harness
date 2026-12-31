import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  AwardIcon,
  CpuIcon,
  FlameIcon,
  LayersIcon,
  SendIcon,
  SquareFunctionIcon,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { today } from '@/api/core'
import type { components } from '@/api/generated'
import { errorMessage, http } from '@/api/http'
import { cn } from '@/lib/cn'
import { DASH, fmt } from '@/lib/format'

type QuarterStanding = components['schemas']['QuarterStanding']

import { useNow } from '@/lib/now'
import { useRefetchOn } from '@/lib/ws'
import { ErrorNotice, LINK, Page, Panel, Progress, Skeleton, TEXT_TONE, type Tone } from '@/ui/kit'
import { ActivityPanel } from './activity'
import { streak as streakQuery } from './consultant'
import { DistributionPanel } from './distribution'
import { GeniusPanel, StatsPanel } from './genius'
import { GettingStarted } from './getting-started'
import { Notifications } from './notifications'
import { OperatorUsageDialog, operatorUsage } from './operators'
import { PayPanel } from './pay'
import { RunToday } from './run-today'
import { WorkInFlight } from './work'

const DAY_SECONDS = 24 * 60 * 60
const TILE_LINK = cn(LINK, 'whitespace-nowrap')

export function DashboardScreen() {
  const day = useQuery({ queryKey: ['today'], queryFn: () => today.get() })
  useRefetchOn('simulations', ['today'], 10_000)
  const sims = day.data?.simulations

  const quarter = useQuery({
    queryKey: ['quarter'],
    queryFn: () => http.get<QuarterStanding>('/api/quarter'),
    staleTime: 10 * 60 * 1000,
  })
  const operators = useQuery(operatorUsage)
  const streak = useQuery(streakQuery)
  useRefetchOn('simulations', streakQuery.queryKey, 60_000)
  const [showOperators, setShowOperators] = useState(false)
  const used = operators.data?.operators.filter((o) => o.alphas > 0).length ?? 0

  return (
    <Page>
      {sims ? (
        <Hero name={day.data?.you.fullName} text={sims.headline} />
      ) : (
        !day.isError && (
          <Skeleton className="mx-1 mt-2 h-18 w-2/3" label="Loading today's figures" />
        )
      )}
      <GettingStarted today={day.data} />
      <RunToday today={day.data} />
      {day.isError && <ErrorNotice error={day.error} title="Today's figures could not load" />}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
        <StatTile
          icon={<AwardIcon />}
          label="Submitted Alphas"
          loading={quarter.isPending}
          value={quarter.isError ? '—' : fmt.int(quarter.data?.submitted)}
          tone={quarter.data?.submitted ? 'profit' : 'neutral'}
          hint={
            <>
              {quarter.isError
                ? 'The count could not load.'
                : `Submitted in ${quarter.data?.label ?? 'this quarter'}`}
              {' · '}
              <Link
                to="/tasks"
                search={{ view: 'submittable' }}
                hash="submission-order"
                className={TILE_LINK}
              >
                Submission Order
              </Link>
            </>
          }
        />
        <StatTile
          icon={<CpuIcon />}
          label="Simulations Left Today"
          loading={!sims}
          value={
            sims && (
              <>
                {sims.exact ? '' : '~'}
                {fmt.int(sims.remaining)}
                <span className="text-body text-ink-subtle"> / {fmt.int(sims.limit)}</span>
              </>
            )
          }
          extra={
            sims && (
              <Progress
                value={sims.limit ? sims.used / sims.limit : 0}
                label="Simulation quota depletion"
                mark={{
                  at: 1 - sims.resetsInSeconds / DAY_SECONDS,
                  label: `${fmt.pct(1 - sims.resetsInSeconds / DAY_SECONDS, 0)} of the quota day gone`,
                }}
              />
            )
          }
          hint={
            sims && (
              <>
                Resets in{' '}
                <ResetCountdown seconds={sims.resetsInSeconds} since={day.dataUpdatedAt} />
                {sims.exact ? '' : ' · estimate until the first result today'}
              </>
            )
          }
        />
        <StatTile
          icon={<SendIcon />}
          label="Sent Today"
          loading={!sims}
          value={sims && fmt.int(sims.used)}
          hint={
            sims && (
              <>
                <span className="num">
                  {fmt.pct(sims.limit ? sims.used / sims.limit : null, 0)}
                </span>{' '}
                of the allowance
              </>
            )
          }
        />
        <StatTile
          icon={<LayersIcon />}
          label="Pyramids Completed"
          loading={quarter.isPending}
          value={quarter.isError ? '—' : fmt.int(quarter.data?.pyramidsFormulated)}
          hint={
            <>
              {quarter.isError ? (
                'The count could not load.'
              ) : (
                <>
                  <span className="num">{fmt.int(quarter.data?.alphasPerPyramid)}</span> submitted
                  Alphas complete one
                  {quarter.data?.pyramidsStarted ? (
                    <>
                      {' · '}
                      <span className="num">{fmt.int(quarter.data.pyramidsStarted)}</span> started
                    </>
                  ) : null}
                </>
              )}
              {' · '}
              <Link to="/pyramids" className={TILE_LINK}>
                Pyramids
              </Link>
            </>
          }
        />
        <StatTile
          icon={<SquareFunctionIcon />}
          label="Operators Used"
          loading={operators.isPending}
          value={
            operators.data ? (
              <>
                {fmt.int(used)}
                <span className="text-body text-ink-subtle">
                  {' '}
                  / {fmt.int(operators.data.operators.length)}
                </span>
              </>
            ) : (
              DASH
            )
          }
          hint={
            operators.data ? (
              <>
                <span className="num">{fmt.int(operators.data.operators.length - used)}</span> not
                used yet in {operators.data.label}
                {' · '}
                <button type="button" className={TILE_LINK} onClick={() => setShowOperators(true)}>
                  All Operators
                </button>
              </>
            ) : (
              errorMessage(operators.error)
            )
          }
        />
        <StatTile
          icon={<FlameIcon />}
          label="Simulation Streak"
          loading={streak.isPending}
          value={
            streak.data ? (
              <>
                {fmt.int(streak.data.active)}
                <span className="text-body text-ink-subtle">
                  {' '}
                  / best {fmt.int(streak.data.max)}
                </span>
              </>
            ) : (
              DASH
            )
          }
          hint={
            streak.data ? (
              <>
                {streak.data.activeToday ? (
                  'Today counts already'
                ) : (
                  <span className="text-status-warning">Simulate today to keep it</span>
                )}
                {streak.data.freeze?.usedDate &&
                  ` · freeze used ${fmt.date(streak.data.freeze.usedDate)}`}
              </>
            ) : (
              errorMessage(streak.error)
            )
          }
        />
      </div>
      {operators.data && (
        <OperatorUsageDialog
          usage={operators.data}
          open={showOperators}
          onOpenChange={setShowOperators}
          footer={
            <p className="mt-3 text-body-compact text-ink-subtle">
              To have the LLM reach for the unused ones, tick{' '}
              <span className="text-ink">Favour operators unused this quarter</span> in the{' '}
              <Link to="/labs/power-pool" className={LINK}>
                LLM Power Pool Lab
              </Link>
              .
            </p>
          }
        />
      )}

      <WorkInFlight />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
        <GeniusPanel />
        <div className="flex min-w-0 flex-col gap-4">
          <Notifications />
          <StatsPanel />
        </div>
        <ActivityPanel name="simulations" title="Simulated Alphas" />
        <ActivityPanel name="submissions" title="Submitted Alphas" />
      </div>
      <DistributionPanel />
      <PayPanel />
    </Page>
  )
}

function Hero({ name, text }: { name?: string | null | undefined; text: string }) {
  const parts = text.split(/(~?\d[\d,.]*%?)/)
  return (
    <header className="flex flex-col px-1 pt-2 pb-1">
      {name && <p className="text-display text-ink">Welcome, {name}</p>}
      <h1 className="text-display text-wrap text-ink-muted">
        {parts.map((part, i) =>
          i % 2 === 1 ? (
            <span key={i} className="num text-display text-primary">
              {part}
            </span>
          ) : (
            part
          ),
        )}
      </h1>
    </header>
  )
}

function StatTile({
  icon,
  label,
  value,
  hint,
  tone = 'neutral',
  loading,
  extra,
}: {
  icon?: ReactNode
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: Tone
  loading: boolean
  extra?: ReactNode
}) {
  return (
    <Panel bodyClassName="flex h-full flex-col justify-between gap-3">
      <div className="flex min-h-5 items-center gap-2">
        {icon && <span className="text-ink-subtle [&_svg]:size-3.5">{icon}</span>}
        <span className="text-caption font-medium uppercase tracking-wide text-ink-subtle">
          {label}
        </span>
      </div>
      {loading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-6 w-28" />
          <Skeleton className="h-4 w-40" />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <span className={cn('num text-headline font-semibold leading-none', TEXT_TONE[tone])}>
            {value}
          </span>
          {extra}
          {hint && <span className="text-body-compact text-ink-subtle">{hint}</span>}
        </div>
      )}
    </Panel>
  )
}

function ResetCountdown({ seconds, since }: { seconds: number; since: number }) {
  const now = useNow(1000)
  return <span className="num">{fmt.countdown(seconds - Math.max(0, (now - since) / 1000))}</span>
}
