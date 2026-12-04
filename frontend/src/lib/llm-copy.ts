import { CORE_METRICS, CORE_ORDER } from '@/lib/format'

export interface CopyAlpha {
  expression: string | null
  sharpe: number | null
  settings: [string, string][]
  traits: [string, string][]
  metrics: [string, string][]
}

const BRANCHES = ['Region', 'Delay', 'Universe', 'Neutralization']

function sharedValues(rows: CopyAlpha[], pick: (r: CopyAlpha) => [string, string][]) {
  const labels = [...new Set(rows.flatMap((r) => pick(r).map(([label]) => label)))]
  const value = (r: CopyAlpha, label: string) => pick(r).find(([l]) => l === label)?.[1] ?? '—'
  const shared = labels.filter((l) => new Set(rows.map((r) => value(r, l))).size === 1)
  return { labels, shared, value }
}

export function kvMarkdown({
  title,
  alphas,
  extra = [],
  unit = 'Alpha',
}: {
  title: string
  alphas: CopyAlpha[]
  extra?: string[][]
  unit?: string
}): string {
  const rows = [...alphas].sort(
    (a, b) => (b.sharpe ?? Number.NEGATIVE_INFINITY) - (a.sharpe ?? Number.NEGATIVE_INFINITY),
  )
  const settings = sharedValues(rows, (r) => r.settings)
  const traits = sharedValues(rows, (r) => r.traits)
  const branches = BRANCHES.filter(
    (b) => settings.labels.includes(b) && !settings.shared.includes(b),
  )
  const inline = settings.labels.filter(
    (l) => !settings.shared.includes(l) && !branches.includes(l),
  )
  const oneExpression = rows.length > 0 && new Set(rows.map((r) => r.expression ?? '')).size === 1

  const lines = [title, '']
  if (oneExpression) lines.push('Alpha Expression:', '```', rows[0]?.expression ?? '', '```', '')
  const block = (heading: string, labels: string[], value: (label: string) => string) => {
    if (!labels.length) return
    lines.push(heading, ...labels.map((l) => `${l}: ${value(l)}`), '')
  }
  const first = rows[0]
  if (first) {
    block('Simulation Settings', settings.shared, (l) => settings.value(first, l))
    block(`Every ${unit}`, traits.shared, (l) => traits.value(first, l))
  }
  for (const section of extra) lines.push(...section, '')

  let count = 0
  const ownTraits = traits.labels.filter((l) => !traits.shared.includes(l))
  const alpha = (r: CopyAlpha, level: number) => {
    count += 1
    const heading = inline.map((l) => `${l}: ${settings.value(r, l)}`).join(' · ')
    lines.push(`${'#'.repeat(level)} ${heading || `${unit} ${count}`}`)
    if (!oneExpression) lines.push(`- Expression: \`${(r.expression ?? '').replace(/\s+/g, ' ')}\``)
    for (const label of ownTraits) lines.push(`- ${label}: ${traits.value(r, label)}`)
    for (const [label, value] of r.metrics) lines.push(`- ${label}: ${value}`)
    lines.push('')
  }
  const section = (group: CopyAlpha[], depth: number) => {
    const branch = branches[depth]
    if (branch === undefined) {
      for (const r of group) alpha(r, depth + 2)
      return
    }
    const groups = new Map<string, CopyAlpha[]>()
    for (const r of group) {
      const value = settings.value(r, branch)
      const members = groups.get(value)
      if (members) members.push(r)
      else groups.set(value, [r])
    }
    for (const [value, members] of groups) {
      lines.push(`${'#'.repeat(depth + 2)} ${branch}: ${value}`, '')
      section(members, depth + 1)
    }
  }
  section(rows, 0)
  return lines.join('\n').trimEnd()
}

export function coreMetrics(r: {
  sharpe: number | null
  turnover: number | null
  fitness: number | null
  returns: number | null
  drawdown: number | null
  margin: number | null
  longCount?: number | null | undefined
  shortCount?: number | null | undefined
}): [string, string][] {
  const count = (v: number | null | undefined) => (v == null ? '—' : String(v))
  return [
    ...CORE_ORDER.map((k): [string, string] => [CORE_METRICS[k].label, CORE_METRICS[k].show(r[k])]),
    ['Long Count', count(r.longCount)],
    ['Short Count', count(r.shortCount)],
  ]
}
