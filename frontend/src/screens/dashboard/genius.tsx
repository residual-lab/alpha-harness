import { useQuery } from '@tanstack/react-query'
import { today } from '@/api/core'
import { DASH, fmt, isNum } from '@/lib/format'
import { ownRow } from '@/screens/leaderboard/api'
import { ErrorNotice, Metric, Panel, Skeleton, signTone, TEXT_TONE } from '@/ui/kit'
import { type Standing, stats, summary } from './consultant'

const todayQuery = { queryKey: ['today'], queryFn: () => today.get() }

const LEVELS = ['Gold', 'Expert', 'Master', 'Grandmaster'] as const

type Bars = readonly [number, number, number]

/** Read off BRAIN's Genius page: no endpoint gives them, and BRAIN can change them each quarter. */
const BARS_QUARTER = '2026-Q4'
const SIGNALS: Bars = [20, 120, 220]
const PYRAMIDS: Bars = [10, 30, 60]
const PERFORMANCE: Bars = [0.5, 1, 2]

const titled = (level: string | null | undefined) =>
  level ? level.charAt(0) + level.slice(1).toLowerCase() : DASH

const day = (iso: string | undefined) => fmt.date(iso?.slice(0, 10))

function positionOf(value: number, bars: Bars) {
  const edges = [0, ...bars, bars[2] * 1.5]
  const level = bars.filter((b) => value >= b).length
  const low = edges[level] ?? 0
  const high = edges[level + 1] ?? low + 1
  return (level + Math.min(1, Math.max(0, (value - low) / (high - low)))) / LEVELS.length
}

function Criterion({
  label,
  value,
  bars,
  show,
  judged,
  missing,
}: {
  label: string
  value: number | null | undefined
  bars: Bars
  show: (v: number) => string
  judged?: boolean
  missing?: string
}) {
  if (!isNum(value))
    return (
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <span className="text-body text-ink-muted">{label}</span>
        <span className="text-body-compact text-ink-subtle">{missing ?? 'Not reported yet'}</span>
      </div>
    )
  const level = bars.filter((b) => value >= b).length
  const next = bars[level]
  const at = `${positionOf(value, bars) * 100}%`
  const standing = isNum(next)
    ? `${show(next - value)} more to ${LEVELS[level + 1]}`
    : `At ${LEVELS[level]}`
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <span className="text-body text-ink-muted">
          {label}{' '}
          <span className={`num font-semibold ${TEXT_TONE[judged ? signTone(value) : 'neutral']}`}>
            {show(value)}
          </span>
        </span>
        <span className="text-body-compact text-ink-subtle">{standing}</span>
      </div>
      <div
        role="img"
        aria-label={`${label}: ${show(value)}, ${standing}`}
        className="relative h-1.5 rounded-pill bg-surface-4"
      >
        <span className="absolute inset-y-0 left-0 rounded-pill bg-primary" style={{ width: at }} />
        {bars.map((b, i) => (
          <span
            key={b}
            className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 bg-ink-subtle"
            style={{ left: `${(i + 1) * 25}%` }}
          />
        ))}
      </div>
      <div aria-hidden className="grid grid-cols-4 text-caption text-ink-subtle">
        <span />
        {bars.map((b) => (
          <span key={b} className="num -translate-x-1/2 justify-self-start text-caption">
            {b}
          </span>
        ))}
      </div>
    </div>
  )
}

function TieBreakers({ standing: s }: { standing: Standing }) {
  return (
    <section className="flex flex-col gap-3 border-t border-hairline pt-4">
      <h3 className="text-body font-medium text-ink">Tie-Breakers</h3>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Metric label="Operators / Alpha" value={fmt.ratio(s.operatorAvg)} hint="Lower is better" />
        <Metric label="Fields / Alpha" value={fmt.ratio(s.fieldAvg)} hint="Lower is better" />
        <Metric label="Max Sim Streak" value={fmt.int(s.maxSimulationStreak)} hint="Days" />
        <Metric label="Operators Used" value={fmt.int(s.operatorCount)} hint="Higher is better" />
        <Metric label="Fields Used" value={fmt.int(s.fieldCount)} hint="Higher is better" />
        <Metric
          label="Community"
          value={fmt.ratio(s.communityActivity, 1)}
          hint="Higher is better"
        />
      </div>
    </section>
  )
}

export function GeniusPanel() {
  const query = useQuery(summary)
  const performance = query.data?.performance
  const now = performance?.current
  const me = useQuery(todayQuery).data?.you.userId
  const quarterStart = now?.quarter.startDate.slice(0, 10)
  // The summary's own rank lags behind the board by days.
  const mine = useQuery({
    ...ownRow('genius', quarterStart ?? null, me ?? null),
    enabled: Boolean(me && quarterStart),
  })
  const rank = mine.data?.results[0]?.['rank']
  return (
    <Panel
      title={`Genius Level: ${titled(performance?.currentLevel)}`}
      description={
        now
          ? `${now.quarter.name}, ends ${day(now.quarter.endDate)} · best level ${titled(performance?.bestLevel)}${isNum(rank) ? ` · leaderboard rank ${fmt.int(rank)}` : ''}`
          : undefined
      }
      bodyClassName="flex flex-col gap-4"
    >
      {query.isPending ? (
        <Skeleton className="h-72" label="Loading your Genius standing" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title="Your Genius standing could not load" />
      ) : now ? (
        <>
          <Criterion label="Signals" value={now.alphaCount} bars={SIGNALS} show={fmt.int} />
          <Criterion
            label="Pyramids Completed"
            value={now.pyramidCount}
            bars={PYRAMIDS}
            show={fmt.int}
          />
          <Criterion
            label="Combined Alpha Performance"
            value={now.combinedAlphaPerformance}
            bars={PERFORMANCE}
            show={fmt.ratio}
            judged
          />
          <Criterion
            label="Combined Power Pool Performance"
            value={now.combinedPowerPoolAlphaPerformance}
            bars={PERFORMANCE}
            show={fmt.ratio}
            judged
          />
          <Criterion
            label="Combined Selected Performance"
            value={now.combinedSelectedAlphaPerformance}
            bars={PERFORMANCE}
            show={fmt.ratio}
            judged
            missing="No matching Alphas, refreshed monthly"
          />
          <Criterion
            label="Combined Osmosis Performance"
            value={now.combinedOsmosisPerformance}
            bars={PERFORMANCE}
            show={fmt.ratio}
            judged
            missing="Needs 30 valid Osmosis PnL days in 3 months"
          />
          <p className="text-body-compact text-ink-subtle">
            Marks are where Expert, Master and Grandmaster start, as BRAIN set them for{' '}
            {BARS_QUARTER}.{now.quarter.name !== BARS_QUARTER && ' This quarter’s may differ.'}
          </p>
          <TieBreakers standing={now} />
        </>
      ) : (
        <p className="text-body text-ink-subtle">BRAIN sent no standing for this quarter.</p>
      )}
    </Panel>
  )
}

const OSMOSIS_POINTS = 100_000
const OSMOSIS_ALPHAS = 10

function Osmosis() {
  const query = useQuery(summary)
  const scopes = query.data?.osmosis ?? []
  const funded = scopes.filter((s) => s.pointsAllocated > 0)
  if (!query.data) return null
  return (
    <section className="flex flex-col gap-2 border-t border-hairline pt-4">
      <h3 className="text-body font-medium text-ink">Osmosis Allocation</h3>
      {funded.map((s) => {
        const qualifies = s.pointsAllocated >= OSMOSIS_POINTS && s.alphas >= OSMOSIS_ALPHAS
        return (
          <div
            key={`${s.region}-${s.delay}`}
            className="grid grid-cols-[4rem_1fr_auto_auto] gap-3 text-body-compact whitespace-nowrap max-sm:gap-2"
          >
            <span className="text-ink">
              {s.region} D{s.delay}
            </span>
            <span className="num text-right text-ink-muted">
              {fmt.int(s.pointsAllocated)}
              <span className="max-sm:sr-only"> pts</span>
            </span>
            <span className="num text-right text-ink-muted">{fmt.int(s.alphas)} Alphas</span>
            <span className={qualifies ? 'text-pnl-positive-text' : 'text-status-warning'}>
              {qualifies ? 'Qualifies' : 'Falls short'}
            </span>
          </div>
        )
      })}
      <p className="text-body-compact text-ink-subtle">
        {funded.length === 0 && 'No points allocated. '}
        {fmt.int(scopes.length - funded.length)} other scopes have no points. A scope qualifies at{' '}
        {fmt.int(OSMOSIS_POINTS)} points and {OSMOSIS_ALPHAS} Alphas.
      </p>
    </section>
  )
}

export function StatsPanel() {
  const query = useQuery(stats)
  const s = query.data?.leaderboard
  return (
    <Panel title="Consultant Stats" bodyClassName="flex flex-col gap-4">
      {query.isPending ? (
        <Skeleton className="h-32" label="Loading your consultant stats" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title="Your consultant stats could not load" />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Metric label="Value Factor" value={fmt.ratio(s?.valueFactor)} />
          <Metric label="Weight Factor" value={fmt.ratio(s?.weightFactor)} />
          <Metric label="Osmosis Rank" value={fmt.ratio(s?.dailyOsmosisRank)} hint="Daily" />
          <Metric
            label="Submissions"
            value={fmt.int(s?.submissionsCount)}
            hint={`${fmt.int(s?.superAlphaSubmissionsCount)} SuperAlphas`}
          />
          <Metric
            label="Mean Prod Corr"
            value={fmt.ratio(s?.meanProdCorrelation)}
            hint={`SuperAlphas ${fmt.ratio(s?.superAlphaMeanProdCorrelation)}`}
          />
          <Metric
            label="Mean Self Corr"
            value={fmt.ratio(s?.meanSelfCorrelation)}
            hint={`SuperAlphas ${fmt.ratio(s?.superAlphaMeanSelfCorrelation)}`}
          />
        </div>
      )}
      <Osmosis />
    </Panel>
  )
}
