import { fmt } from '@/lib/format'
import { coreMetrics, kvMarkdown } from '@/lib/llm-copy'
import type { LabTask, RankedAlpha } from './api'

const SETTINGS: [string, string][] = [
  ['region', 'Region'],
  ['universe', 'Universe'],
  ['delay', 'Delay'],
  ['decay', 'Decay'],
  ['neutralization', 'Neutralization'],
  ['truncation', 'Truncation'],
  ['pasteurization', 'Pasteurization'],
  ['nanHandling', 'NaN Handling'],
  ['maxTrade', 'Max Trade'],
  ['maxPosition', 'Max Position'],
]

const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))

const failed = (r: RankedAlpha) =>
  r.pending || r.submittable || !r.failedChecks.length ? null : r.failedChecks.join(', ')

function failedSets(rows: RankedAlpha[]) {
  const counts = new Map<string, number>()
  for (const r of rows) {
    const set = failed(r)
    if (set) counts.set(set, (counts.get(set) ?? 0) + 1)
  }
  return new Map(
    [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([set], i) => [set, `F${i + 1}`]),
  )
}

export function resultsMarkdown(task: LabTask, rows: RankedAlpha[]): string {
  const sets = failedSets(rows)
  const checks = (r: RankedAlpha) => {
    if (r.pending) return 'PENDING'
    if (r.submittable) return 'PASS'
    const set = failed(r)
    return set ? `FAIL ${sets.get(set)}` : 'FAIL'
  }
  return kvMarkdown({
    title: `${fmt.int(rows.length)} Results`,
    unit: 'Result',
    extra: sets.size
      ? [['Failed Check Sets', ...[...sets].map(([set, name]) => `${name}: ${set}`)]]
      : [],
    alphas: rows.map((r) => ({
      expression: r.expression,
      sharpe: r.sharpe,
      settings: SETTINGS.filter(([key]) => r.settings?.[key] != null).map(([key, label]) => [
        label,
        text(r.settings?.[key]),
      ]),
      traits: [],
      metrics: [
        ...(task.objectiveLabel === 'Sharpe'
          ? []
          : [[task.objectiveLabel, fmt.ratio(r.value)] as [string, string]]),
        ...coreMetrics(r),
        ['Checks', checks(r)],
      ],
    })),
  })
}
