import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import { neutralizationLabel, splitNeutralizations } from '@/lib/neutralization'
import type { Choice } from '@/lib/scope'
import { Button, Chips, Fieldset } from '@/ui/kit'

const RISK_TITLE = 'Risk (FAST, SLOW, … RAM)'

export function NeutralizationPicker({
  available,
  value,
  onChange,
  legend = 'Neutralization',
  hint,
  disabled,
}: {
  available: Choice[]
  value: string[]
  onChange: (value: string[]) => void
  legend?: string
  hint?: string | undefined
  disabled?: boolean | undefined
}) {
  const blocks = splitNeutralizations(available)
  const chosen = new Set(value)
  const order = available.map((choice) => choice.value)
  const sorted = (values: Iterable<string>) =>
    [...new Set(values)].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  const toggle = (all: boolean, ids: string[]) =>
    onChange(all ? value.filter((v) => !ids.includes(v)) : sorted([...value, ...ids]))

  return (
    <Fieldset legend={legend} hint={hint}>
      <div className="flex flex-col gap-3">
        {blocks.map(({ group, items }) => {
          const ids = items.map((item) => item.value)
          const on = ids.filter((id) => chosen.has(id)).length
          const all = on === ids.length
          return (
            <div
              key={group.id}
              className={cn(
                'flex min-w-0 flex-col rounded-md border transition-colors',
                on > 0 ? 'border-hairline-strong bg-surface-1' : 'border-hairline bg-surface-1',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-hairline-subtle px-3 py-2">
                <div className="flex min-w-0 items-baseline gap-2">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={all}
                    onClick={() => toggle(all, ids)}
                    className="text-body font-medium text-ink transition-colors hover:text-link disabled:text-(--field-text-disabled)"
                  >
                    {group.id === 'risk' ? RISK_TITLE : group.label}
                  </button>
                  <span
                    className={cn(
                      'num text-caption',
                      on > 0 ? 'text-ink-muted' : 'text-ink-subtle',
                    )}
                  >
                    {fmt.int(on)} of {fmt.int(ids.length)}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => toggle(all, ids)}
                >
                  {all ? 'Clear' : 'Select all'}
                </Button>
              </div>
              <div className="p-3">
                <Chips
                  label={group.label}
                  disabled={disabled}
                  value={ids.filter((id) => chosen.has(id))}
                  onChange={(next) =>
                    onChange(sorted([...value.filter((v) => !ids.includes(v)), ...next]))
                  }
                  items={items.map((item) => ({
                    value: item.value,
                    label: neutralizationLabel(item.value, item.label),
                  }))}
                />
              </div>
            </div>
          )
        })}
      </div>
    </Fieldset>
  )
}
