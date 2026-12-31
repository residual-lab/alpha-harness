import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { DASH, fmt, isNum } from '@/lib/format'
import { LEADERBOARD_TABS } from '@/shell/nav'
import { LINK } from '@/ui/kit'
import { Sheet } from '@/ui/overlay'
import {
  type Board,
  type BoardColumn,
  type BoardName,
  type BoardRow,
  boardQuery,
  ownRow,
} from './api'
import { beats, type Entry, isFigure, labelOf, showFigure } from './cells'

/** One consultant's figures beside yours, and where they stand on the other boards. */
export function Profile({
  name,
  board,
  columns,
  them,
  you,
  onClose,
}: {
  name: BoardName
  board: Board
  columns: string[]
  them: Entry | null
  you: BoardRow | undefined
  onClose: () => void
}) {
  const user = them ? String(them['user'] ?? '') : ''
  const place = (['university', 'country'] as const)
    .flatMap((key) => {
      const column = board.columns[key]
      const label = them && column ? labelOf(column, them[key]) : DASH
      return label === DASH ? [] : [label]
    })
    .join(' · ')
  const compared = you !== undefined && !them?.mine
  const figures = columns.flatMap((key) => {
    const column = board.columns[key]
    return isFigure(column) ? [column] : []
  })

  const wins = figures.filter((c) => beats(c, you?.[c.name], them?.[c.name])).length

  return (
    <Sheet
      open={them !== null}
      onOpenChange={(open) => !open && onClose()}
      title={them?.mine ? `${user} (you)` : user}
      description={place || undefined}
      className="max-w-lg"
    >
      {them && (
        <div className="flex flex-col gap-6">
          <Elsewhere name={name} user={user} onLeave={onClose} />
          {compared && (
            <p className="text-body text-ink-muted">
              You are better on <span className="num font-semibold text-ink">{wins}</span> of the{' '}
              <span className="num">{figures.length}</span> figures below.
            </p>
          )}
          <table className="w-full text-body-compact">
            <thead>
              <tr className="border-b border-hairline-strong text-ink-subtle">
                <th className="py-1.5 text-left font-medium">Figure</th>
                <th className="py-1.5 pl-3 text-right font-medium">{user}</th>
                {compared && <th className="py-1.5 pl-3 text-right font-medium">You</th>}
              </tr>
            </thead>
            <tbody>
              {figures.map((column) => (
                <tr key={column.name} className="border-b border-hairline-subtle last:border-b-0">
                  <td className="py-1.5 text-ink-muted">
                    {column.name === 'rank' ? 'Rank' : column.label}
                  </td>
                  <Side column={column} mine={them[column.name]} other={you?.[column.name]} />
                  {compared && (
                    <Side column={column} mine={you[column.name]} other={them[column.name]} />
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Sheet>
  )
}

function Side({ column, mine, other }: { column: BoardColumn; mine: unknown; other: unknown }) {
  const ahead = beats(column, mine, other)
  return (
    <td
      className={`num py-1.5 pl-3 text-right ${ahead ? 'font-semibold text-ink' : 'text-ink-subtle'}`}
    >
      {showFigure(column, mine)}
      {ahead && <span className="sr-only"> (better)</span>}
    </td>
  )
}

const ELSEWHERE = LEADERBOARD_TABS.filter((t) => t.tab !== 'competitions')

function Elsewhere({
  name,
  user,
  onLeave,
}: {
  name: BoardName
  user: string
  onLeave: () => void
}) {
  return (
    <ul className="grid grid-cols-2 gap-3">
      {ELSEWHERE.filter((t) => t.tab !== name).map((t) => (
        <li
          key={t.tab}
          className="flex min-w-0 flex-col gap-1 rounded-md border border-hairline-strong bg-surface-2 px-3 py-2"
        >
          <Link
            to="/leaderboard/$tab"
            params={{ tab: t.tab }}
            onClick={onLeave}
            className={`${LINK} w-fit text-body-compact`}
          >
            {t.label}
          </Link>
          <OnBoard name={t.tab} user={user} />
        </li>
      ))}
    </ul>
  )
}

function OnBoard({ name, user }: { name: BoardName; user: string }) {
  const board = useQuery(boardQuery(name, null))
  const row = useQuery({
    ...ownRow(name, board.data?.period ?? null, user),
    enabled: board.data !== undefined,
  })
  if (board.isError || row.isError)
    return <span className="text-body text-ink-subtle">Could not load</span>
  if (!row.data) return <span className="text-body text-ink-subtle">Looking…</span>
  const found = row.data.results[0]
  if (!found) return <span className="text-body text-ink-subtle">Not on it</span>
  const rank = found['rank']
  const value = found['valueFactor']
  return (
    <span className="text-body text-ink">
      {isNum(rank) ? (
        <>
          Rank <span className="num">{fmt.int(rank)}</span>
        </>
      ) : (
        <>
          Value factor <span className="num">{fmt.ratio(isNum(value) ? value : null)}</span>
        </>
      )}
    </span>
  )
}
