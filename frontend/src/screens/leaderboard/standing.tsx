import { useQuery } from '@tanstack/react-query'
import { fmt, isNum } from '@/lib/format'
import { Panel, Skeleton, TEXT_TONE } from '@/ui/kit'
import {
  type Board,
  type BoardColumn,
  type BoardName,
  type BoardRow,
  type Mark,
  marksQuery,
  placeQuery,
  rowsQuery,
} from './api'
import { beats, isFigure, LOWER_IS_BETTER, RankChange, showFigure, toneOf } from './cells'

const HEADLINES: Record<BoardName, string[]> = {
  consultant: ['valueFactor', 'dailyOsmosisRank', 'submissionsCount', 'meanProdCorrelation'],
  genius: ['alphaCount', 'pyramidCount', 'combinedAlphaPerformance', 'operatorAvg'],
  spc: ['scaledDailyPnl', 'instruments', 'segments', 'validPnlDays'],
  competitions: [],
}
const SHOWN = 4

/** The usual figures for the board, topped up from its own columns when BRAIN changes them. */
function headlines(name: BoardName, board: Board, columns: string[]): string[] {
  const figures = columns.filter(
    (c) => c !== 'rank' && c !== 'dailyRankChange' && isFigure(board.columns[c]),
  )
  const usual = HEADLINES[name].filter((c) => figures.includes(c))
  return [...new Set([...usual, ...figures])].slice(0, SHOWN)
}

export function StandingPanel({
  name,
  board,
  period,
  columns,
  own,
  loading,
}: {
  name: BoardName
  board: Board
  period: string | null
  columns: string[]
  own: BoardRow | undefined
  loading: boolean
}) {
  const shown = headlines(name, board, columns)
  const total = useQuery(rowsQuery(name, { period, grouping: 'user', limit: 1 })).data?.count
  const marks = useQuery({
    ...marksQuery(name, period, shown),
    enabled: own !== undefined && shown.length > 0,
  })
  const ranked = isNum(own?.['rank'])
  const placedBy = shown[0]
  const place = useQuery({
    ...placeQuery(name, period, String(own?.['user'] ?? ''), `-${placedBy}`),
    enabled: own !== undefined && !ranked && placedBy !== undefined,
  })
  if (loading) return <Skeleton className="h-32" label="Finding you on the board" />
  if (!own) return null

  const rank = ranked ? own['rank'] : place.data?.place
  const count = ranked ? total : place.data?.count
  const change = own['dailyRankChange']
  const by = ranked ? undefined : board.columns[placedBy ?? '']?.label
  return (
    <Panel bodyClassName="grid grid-cols-1 gap-x-8 gap-y-5 lg:grid-cols-[minmax(16rem,1fr)_3fr]">
      <div className="flex min-w-0 flex-col gap-3">
        <span className="text-caption font-medium tracking-wide text-ink-subtle uppercase">
          {by ? `Your Place by ${by}` : 'Your Rank'}
        </span>
        {isNum(rank) ? (
          <>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="num text-headline leading-none font-semibold text-ink">
                {fmt.int(rank)}
              </span>
              {count !== undefined && (
                <span className="text-body-compact text-ink-subtle">of {fmt.int(count)}</span>
              )}
              {isNum(change) && (
                <span className="text-body-compact">
                  <RankChange value={change} />
                </span>
              )}
            </span>
            {count !== undefined && count > 0 && <Position rank={rank} total={count} />}
          </>
        ) : place.isError ? (
          <span className="text-body text-ink-subtle">Could not work it out just now.</span>
        ) : (
          <Skeleton className="h-14" label="Finding your place" />
        )}
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
        {shown.map((key) => {
          const column = board.columns[key]
          return (
            column && (
              <Figure
                key={key}
                column={column}
                value={own[key]}
                mark={marks.data?.[key]}
                loading={marks.isPending}
              />
            )
          )
        })}
      </div>
    </Panel>
  )
}

function Figure({
  column,
  value,
  mark,
  loading,
}: {
  column: BoardColumn
  value: unknown
  mark: Mark | undefined
  loading: boolean
}) {
  const lower = LOWER_IS_BETTER.has(column.name)
  const median = mark?.median
  const top = lower ? null : mark?.topTenth
  const verdict = beats(column, value, median)
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <span
        title={column.label}
        className="truncate text-caption font-medium tracking-wide text-ink-subtle uppercase"
      >
        {column.label}
      </span>
      <span
        className={`num text-headline leading-none font-semibold ${TEXT_TONE[isNum(value) ? toneOf(column, value) : 'neutral']}`}
      >
        {showFigure(column, value)}
      </span>
      {loading ? (
        <Skeleton className="h-8" />
      ) : isNum(value) && isNum(median) ? (
        <div className="flex flex-col gap-1.5">
          <Scale value={value} marks={[median, ...(isNum(top) ? [top] : [])]} />
          <span className="flex flex-col text-body-compact text-ink-subtle">
            <span>
              {verdict === null ? 'At' : verdict ? 'Better than' : 'Behind'} median{' '}
              <span className="num text-ink-muted">{showFigure(column, median)}</span>
            </span>
            <span>
              {isNum(top) ? (
                <>
                  Top 10% from <span className="num text-ink-muted">{showFigure(column, top)}</span>
                </>
              ) : (
                'Lower is better'
              )}
            </span>
          </span>
        </div>
      ) : null}
    </div>
  )
}

/** You, as the bar's end, against ticks for the median and the top tenth. */
function Scale({ value, marks }: { value: number; marks: number[] }) {
  const low = Math.min(0, value, ...marks)
  const high = Math.max(0, value, ...marks)
  const at = (v: number) => (high === low ? 0 : ((v - low) / (high - low)) * 100)
  return (
    <div aria-hidden className="relative h-1.5 rounded-pill bg-surface-4">
      <span
        className="absolute inset-y-0 rounded-pill bg-primary"
        style={{ left: `${Math.min(at(0), at(value))}%`, width: `${Math.abs(at(value) - at(0))}%` }}
      />
      {marks.map((mark, i) => (
        <span
          key={i}
          className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 bg-ink-subtle"
          style={{ left: `${Math.min(99.5, Math.max(0.5, at(mark)))}%` }}
        />
      ))}
    </div>
  )
}

function Position({ rank, total }: { rank: number; total: number }) {
  const share = rank / total
  const percent = Math.max(1, Math.ceil(share * 100))
  const text = percent <= 50 ? `Top ${percent}%` : `Ahead of ${Math.floor((1 - share) * 100)}%`
  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="img"
        aria-label={`${text} of the board`}
        className="relative h-1.5 rounded-pill bg-surface-4"
      >
        <span
          className="absolute top-1/2 h-3 w-1 -translate-x-1/2 -translate-y-1/2 rounded-pill bg-primary-hover"
          style={{ left: `${Math.min(99, Math.max(1, (1 - share) * 100))}%` }}
        />
      </div>
      <span className="flex justify-between text-body-compact text-ink-subtle">
        <span>Last</span>
        <span className="text-ink-muted">{text}</span>
        <span>First</span>
      </span>
    </div>
  )
}
