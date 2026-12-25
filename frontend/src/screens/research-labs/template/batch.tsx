import { fmt } from '@/lib/format'
import { Notice, Panel, Textarea } from '@/ui/kit'
import type { TemplateLabPreview, VariableInfo } from './api'

const SEPARATOR = /^[ \t]*---[ \t]*$/m
const MAX_TEMPLATES = 20

export function splitTemplates(text: string) {
  return text
    .split(SEPARATOR.test(text) ? SEPARATOR : /\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
}

export function batchProblem(texts: string[], names: number) {
  if (texts.length < 2) return 'Enter at least two templates.'
  if (texts.length > MAX_TEMPLATES) return `Run up to ${MAX_TEMPLATES} templates at a time.`
  if (names > 64) return 'Use at most 64 distinct variables across all templates.'
  const tooLong = texts.findIndex((t) => t.length > 8000)
  return tooLong < 0 ? null : `Shorten template ${tooLong + 1} to 8,000 characters.`
}

export function variableInfos(plans: TemplateLabPreview[] | undefined) {
  const infos = new Map<string, VariableInfo>()
  for (const plan of plans ?? []) {
    for (const info of plan.variables) {
      const prior = infos.get(info.name)
      infos.set(
        info.name,
        prior
          ? {
              ...info,
              operator: prior.operator || info.operator,
              fields: prior.fieldTypes.join() === info.fieldTypes.join() ? prior.fields : null,
              problems: [...new Set([...prior.problems, ...info.problems])],
            }
          : info,
      )
    }
  }
  return infos
}

export function BatchEditor({
  value,
  onChange,
  texts,
  problem,
  sharedProblems,
  sharedWarnings,
  plans,
  simulations,
}: {
  value: string
  onChange: (text: string) => void
  texts: string[]
  problem: string | null
  sharedProblems: string[]
  sharedWarnings: string[]
  plans: TemplateLabPreview[] | undefined
  simulations: number | null
}) {
  return (
    <Panel
      title="Multiple Templates"
      description={
        <>
          Paste up to {MAX_TEMPLATES} templates, one per line. For multiline templates, put{' '}
          <code className="num">---</code> on a line between templates. Use{' '}
          <code className="num">$field</code> in each to choose the same datasets once under
          Variables.
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Textarea
          aria-label="Templates"
          className="num resize-y"
          rows={6}
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={'rank($field)\nts_rank($field, 20)\nrank(ts_delta($field, 5))'}
        />
        {problem && texts.length > 1 && <Notice tone="error" title={problem} />}
        {!problem && (
          <ol className="divide-y divide-hairline-subtle">
            {texts.map((text, index) => {
              const plan = plans?.[index]
              const size =
                simulations !== null && simulations >= texts.length
                  ? Math.floor(simulations / texts.length) +
                    Number(index < simulations % texts.length)
                  : null
              return (
                <li key={index} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-body-compact">
                    <span className="font-medium text-ink">Template {index + 1}</span>
                    <code className="num min-w-0 flex-1 truncate text-ink-muted" title={text}>
                      {text}
                    </code>
                    {size !== null && (
                      <span className="num text-ink-subtle">
                        {fmt.int(size)} {size === 1 ? 'simulation' : 'simulations'}
                      </span>
                    )}
                  </div>
                  {plan?.problems
                    .filter((message) => !sharedProblems.includes(message))
                    .map((message) => (
                      <p key={message} className="text-body-compact text-pnl-negative-text">
                        {message}
                      </p>
                    ))}
                  {plan?.warnings
                    .filter((message) => !sharedWarnings.includes(message))
                    .map((message) => (
                      <Notice key={message} tone="warn" title={message} />
                    ))}
                  {plan?.sample[0] && !plan.problems.length && (
                    <p className="text-body-compact text-ink-subtle">
                      {fmt.int(plan.combinations)}{' '}
                      {plan.combinations === 1 ? 'combination' : 'combinations'} · Sample Alpha{' '}
                      <code className="num break-all">{plan.sample[0].expression}</code>
                    </p>
                  )}
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </Panel>
  )
}
