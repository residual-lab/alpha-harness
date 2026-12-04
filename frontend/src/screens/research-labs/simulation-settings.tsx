import type { ReactNode } from 'react'
import {
  DEFAULT_TRUNCATION,
  MAX_DECAY,
  MAX_TEST_PERIOD_MONTHS,
  MAX_TEST_PERIOD_YEARS,
} from '@/api/platform'
import { cn } from '@/lib/cn'
import { Field, Fieldset, Input, Segmented } from '@/ui/kit'
import { Select } from '@/ui/overlay'
import { TruncationAgentInfo } from './truncation-agent-info'

type OnOff = 'ON' | 'OFF'

const ON_OFF: { value: OnOff; label: string }[] = [
  { value: 'ON', label: 'On' },
  { value: 'OFF', label: 'Off' },
]

const TILE = 'rounded-md border border-hairline-strong bg-surface-2 p-3'

export const clamp = (text: string, max: number) =>
  Math.min(max, Math.max(0, Math.round(Number(text) || 0)))

export const truncationOf = (text: string): number | null => {
  if (!text.trim()) return DEFAULT_TRUNCATION
  const value = Number(text)
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
}

export const testPeriodOf = (years: string, months: string) => {
  const whole = clamp(years, MAX_TEST_PERIOD_YEARS)
  return `P${whole}Y${whole === MAX_TEST_PERIOD_YEARS ? 0 : clamp(months, MAX_TEST_PERIOD_MONTHS)}M0D`
}

export function SimulationSettingsFields({
  decay,
  setDecay,
  truncation,
  setTruncation,
  truncationAgent = false,
  setTruncationAgent,
  agentSummary,
  pasteurization,
  setPasteurization,
  nanHandling,
  setNanHandling,
  visualization,
  setVisualization,
  testYears,
  setTestYears,
  testMonths,
  setTestMonths,
}: {
  decay: string
  setDecay: (v: string) => void
  truncation: string
  setTruncation: (v: string) => void
  truncationAgent?: boolean | undefined
  setTruncationAgent?: ((v: boolean) => void) | undefined
  agentSummary?: ReactNode
  pasteurization?: OnOff | undefined
  setPasteurization?: ((v: OnOff) => void) | undefined
  nanHandling: OnOff
  setNanHandling: (v: OnOff) => void
  visualization?: OnOff | undefined
  setVisualization?: ((v: OnOff) => void) | undefined
  testYears: string
  setTestYears: (v: string) => void
  testMonths: string
  setTestMonths: (v: string) => void
}) {
  const badTruncation = !truncationAgent && truncationOf(truncation) === null
  const tiles = 4 + Number(Boolean(setPasteurization)) + Number(Boolean(setVisualization))
  return (
    <div
      className={cn(
        'grid grid-cols-1 gap-4 sm:grid-cols-2',
        tiles === 6 ? 'xl:grid-cols-3' : tiles === 5 ? 'xl:grid-cols-5' : 'xl:grid-cols-4',
      )}
    >
      <Field label="Decay" className={TILE}>
        <Input
          type="number"
          min={0}
          max={MAX_DECAY}
          step={1}
          value={decay}
          onChange={(e) => setDecay(e.target.value)}
        />
      </Field>
      <Field
        label="Truncation"
        className={TILE}
        error={badTruncation ? 'A number from 0 to 1.' : undefined}
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            {setTruncationAgent && (
              <div className="shrink-0">
                <Segmented
                  label="Truncation"
                  items={[
                    { value: 'single', label: 'Single' },
                    { value: 'agent', label: 'Agent' },
                  ]}
                  value={truncationAgent ? 'agent' : 'single'}
                  onChange={(v) => setTruncationAgent(v === 'agent')}
                />
              </div>
            )}
            {!truncationAgent && (
              <Input
                type="number"
                min={0}
                max={1}
                step={0.01}
                aria-label="Truncation"
                aria-invalid={badTruncation || undefined}
                className="min-w-0 flex-1"
                value={truncation}
                onChange={(e) => setTruncation(e.target.value)}
              />
            )}
            {setTruncationAgent && (
              <div className="shrink-0">
                <TruncationAgentInfo />
              </div>
            )}
          </div>
          {truncationAgent && <p className="text-body-compact text-ink-muted">{agentSummary}</p>}
        </div>
      </Field>
      {pasteurization && setPasteurization && (
        <Field label="Pasteurization" className={TILE}>
          <Select
            label="Pasteurization"
            value={pasteurization}
            onChange={setPasteurization}
            items={ON_OFF}
          />
        </Field>
      )}
      <Field label="NaN Handling" className={TILE}>
        <Select label="NaN Handling" value={nanHandling} onChange={setNanHandling} items={ON_OFF} />
      </Field>
      {visualization && setVisualization && (
        <Field
          label="Visualization"
          className={TILE}
          hint={
            visualization === 'ON'
              ? 'Slower, and in Full mode: Quick mode draws none. BRAIN keeps the charts a week.'
              : undefined
          }
        >
          <Select
            label="Visualization"
            value={visualization}
            onChange={setVisualization}
            items={ON_OFF}
          />
        </Field>
      )}
      <Fieldset legend="Test Period" className={TILE}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Input
              type="number"
              min={0}
              max={MAX_TEST_PERIOD_YEARS}
              step={1}
              aria-label="Test period, years"
              className="min-w-14 flex-1"
              value={testYears}
              onChange={(e) => setTestYears(e.target.value)}
            />
            <span className="shrink-0 text-body-compact text-ink-subtle">Years</span>
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Input
              type="number"
              min={0}
              max={
                clamp(testYears, MAX_TEST_PERIOD_YEARS) === MAX_TEST_PERIOD_YEARS
                  ? 0
                  : MAX_TEST_PERIOD_MONTHS
              }
              step={1}
              aria-label="Test period, months"
              className="min-w-14 flex-1"
              value={testMonths}
              onChange={(e) => setTestMonths(e.target.value)}
            />
            <span className="shrink-0 text-body-compact text-ink-subtle">Months</span>
          </span>
        </div>
      </Fieldset>
    </div>
  )
}
