import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { cn } from '@/lib/cn'
import { CORE_METRICS, CORE_ORDER, fmt } from '@/lib/format'
import { useCores } from '@/lib/preferences'
import { followOtherTabs } from '@/lib/tabs'
import { useProviderLabel } from '@/screens/ai/shared'
import { AddTaskButtons, useAddTask } from '@/screens/research-labs/add-task'
import { MAX_SIMULATIONS, simulationsValid, useLabPreview } from '@/screens/research-labs/lab-task'
import { powerPoolLab } from '@/screens/research-labs/power-pool/api'
import { type RemixRequest, remixLab } from '@/screens/research-labs/remix/api'
import { CoresSetting, SimulationsSetting } from '@/screens/research-labs/task-settings'
import { templateLab } from '@/screens/research-labs/template/api'
import { TemplateEditor } from '@/screens/research-labs/template/editor'
import { AlphaPanel, HeldMetrics } from '@/screens/tools/one-alpha'
import {
  Badge,
  Button,
  Checkbox,
  Chips,
  Disclosure,
  ErrorNotice,
  Field,
  Fieldset,
  Metric,
  Notice,
  Page,
  PageHeader,
  Panel,
  Segmented,
  Skeleton,
  Textarea,
} from '@/ui/kit'
import { Select } from '@/ui/overlay'

const AXES = [
  'settings',
  'operators',
  'fields',
  'parameters',
  'grouping',
  'wrappers',
  'composition',
  'direction',
] as const
type Axis = (typeof AXES)[number]

const AXIS_LABEL: Record<Axis, string> = {
  settings: 'Settings',
  operators: 'Operators',
  fields: 'Fields',
  parameters: 'Parameters',
  grouping: 'Grouping',
  wrappers: 'Wrappers',
  composition: 'Composition',
  direction: 'Direction',
}

const AXIS_ABOUT: Record<Axis, string> = {
  settings: 'Market, Neutralization, Decay and Truncation, where its fields are downloaded.',
  operators: 'An operator swapped for another of its family, such as ts_mean for ts_decay_linear.',
  fields: 'Data fields swapped for others near them: same dataset, subcategory or category.',
  parameters: 'Lookbacks and constants, such as 20 days to 60.',
  grouping: 'The group a group_ operator compares within: industry, sector, a bucket of a field.',
  wrappers: 'The outer shape: rank, zscore, smoothing, trade_when, the residual after a factor.',
  composition: 'The signal combined with a second one: a ratio, a difference, a condition.',
  direction: 'The sign of the whole Alpha or of one part.',
}

const TIERS = ['dataset', 'subcategory', 'category'] as const
type Tier = (typeof TIERS)[number]

const TIER_LABEL: Record<Tier, string> = {
  dataset: 'Same dataset',
  subcategory: 'Same subcategory',
  category: 'Same category',
}

const PROMOTE = [0.5, 0.6, 0.7] as const

interface RemixDraft {
  model: string | null
  onlyModel: boolean
  cores: number | null
  simulations: number | null
  axes: Axis[]
  tiers: Tier[]
  promoteBelow: number
}

const useDraft = create<RemixDraft>()(
  persist(
    (): RemixDraft => ({
      model: null,
      onlyModel: false,
      cores: null,
      simulations: null,
      axes: [...AXES],
      tiers: [...TIERS],
      promoteBelow: 0.7,
    }),
    {
      name: 'alpha-harness-remix-lab',
      version: 2,
      migrate: (stored) => ({
        ...(stored as RemixDraft),
        axes: [...AXES],
        tiers: [...TIERS],
        promoteBelow: 0.7,
      }),
    },
  ),
)
followOtherTabs(useDraft)

const PRE =
  'num max-h-80 overflow-auto rounded-md border border-hairline bg-canvas p-3 text-body-compact whitespace-pre-wrap text-ink-muted'

const NO_PRESETS: Record<string, string> = {}
const NO_VARIABLES = {}
const NO_INFOS = new Map()
const NO_PROBLEMS: string[] = []
const IGNORE = () => {}

const VERDICT: Record<string, { tone: 'profit' | 'warn' | 'loss'; label: string }> = {
  submittable: { tone: 'profit', label: 'Submittable' },
  pending: { tone: 'warn', label: 'Still being judged' },
  refused: { tone: 'loss', label: 'Not submittable' },
}

export function RemixLabScreen() {
  const search = useSearch({ from: '/labs/remix' })
  const navigate = useNavigate()
  const alphaId = search.alpha ?? ''
  const [typed, setTyped] = useState(alphaId)
  const [idea, setIdea] = useState('')
  useEffect(() => {
    setTyped(search.alpha ?? '')
    setIdea('')
  }, [search.alpha])

  const draft = useDraft()
  const set = useDraft.setState
  const options = useQuery({
    queryKey: ['power-pool-lab', 'options'],
    queryFn: powerPoolLab.options,
  })
  const models = options.data?.models ?? []
  const providerLabel = useProviderLabel()
  const model =
    draft.model && models.some((m) => m.ref === draft.model)
      ? draft.model
      : (options.data?.defaultModel ?? null)
  const operators = useQuery({
    queryKey: ['template-lab', 'options'],
    queryFn: () => templateLab.options(),
    staleTime: 5 * 60_000,
  })
  const reference = useMemo(() => operators.data?.reference ?? [], [operators.data])

  const cores = useCores(draft.cores)
  const body: RemixRequest = {
    alpha_id: alphaId,
    axes: draft.axes,
    tiers: draft.tiers,
    promote_below: draft.promoteBelow,
    model,
    only_model: draft.onlyModel,
    idea,
    cores,
    simulations: draft.simulations ?? 0,
  }
  const { preview, current } = useLabPreview('remix-lab', body, remixLab.preview, {
    enabled: alphaId.length > 0,
  })
  const plan = preview.data?.alphaId === alphaId ? preview.data : undefined
  const maxSimulations = options.data?.maxSimulations ?? MAX_SIMULATIONS
  const add = useAddTask(() => remixLab.addTask(body))
  const analysed = typed.trim() === alphaId && alphaId.length > 0
  const fields = plan?.tiers.reduce((sum, t) => sum + t.fields, 0) ?? 0
  const tierCount = new Map(plan?.tiers.map((t) => [t.tier, t.fields]))
  const seesFields = draft.axes.includes('fields') || draft.axes.includes('composition')
  const blocked = !analysed
    ? 'Analyse a parent Alpha first.'
    : (plan?.problems[0] ?? (draft.simulations === null ? 'Enter the simulations to run.' : null))
  const ready =
    plan !== undefined &&
    current &&
    blocked === null &&
    simulationsValid(draft.simulations, maxSimulations)
  const judged = plan?.verdict ? VERDICT[plan.verdict] : undefined

  const analyse = (event: React.FormEvent) => {
    event.preventDefault()
    void navigate({
      to: '/labs/remix',
      search: typed.trim() ? { alpha: typed.trim() } : {},
      replace: true,
    })
  }

  return (
    <Page>
      <PageHeader
        sticky
        title="LLM Remix Lab"
        description="Give the AI a submittable Alpha. It searches the space around it along every axis you allow, 20 children a call, steering toward children that pass BRAIN's checks and move away from their parent."
        actions={<AddTaskButtons add={add} disabled={!ready} blocked={blocked} />}
      />
      {options.isError && <ErrorNotice error={options.error} title="Could not load the models" />}
      {options.isSuccess && models.length === 0 && (
        <Notice
          tone="warn"
          title="This lab needs a model"
          action={
            <Button size="sm" render={<Link to="/ai/$tab" params={{ tab: 'models' }} />}>
              Set up a model
            </Button>
          }
        >
          Add a Key in LLM Integration and set up a model for it, with the limits your provider
          shows you.
        </Notice>
      )}

      <AlphaPanel
        draft={typed}
        setDraft={setTyped}
        onAnalyse={analyse}
        error={preview.isError && !plan ? preview.error : null}
        problems={undefined}
      />

      {alphaId && !plan && preview.isPending && (
        <Skeleton className="h-64" label="Reading the parent Alpha" />
      )}

      {plan && (
        <div
          className={cn(
            'flex flex-col gap-4 transition-opacity',
            !analysed && 'pointer-events-none opacity-50',
          )}
        >
          {plan.expression && (
            <Panel
              title="Parent"
              actions={judged && <Badge tone={judged.tone}>{judged.label}</Badge>}
              bodyClassName="flex flex-col gap-4"
            >
              <TemplateEditor
                readOnly
                label="Parent Expression"
                value={plan.expression}
                onChange={IGNORE}
                reference={reference}
                presets={NO_PRESETS}
                variables={NO_VARIABLES}
                infos={NO_INFOS}
                problems={NO_PROBLEMS}
              />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                <HeldMetrics settings={plan.settings} />
              </div>
              {Object.keys(plan.stats).length > 0 && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                  {CORE_ORDER.map((key) => (
                    <Metric
                      key={key}
                      boxed
                      size="sm"
                      label={CORE_METRICS[key].label}
                      value={CORE_METRICS[key].show(plan.stats[key])}
                    />
                  ))}
                </div>
              )}
              {plan.parentFields.length > 0 && (
                <Fieldset legend="Data Fields It Reads">
                  <ul className="flex flex-col gap-1.5 text-body-compact">
                    {plan.parentFields.map((f) => (
                      <li key={f.field} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="num text-ink">{f.field}</span>
                        <Badge tone="outline">{f.dataset ?? 'Not downloaded'}</Badge>
                        {f.subcategory && (
                          <span className="text-ink-subtle">
                            {f.subcategory} · {f.category}
                          </span>
                        )}
                        {f.description && (
                          <span className="min-w-0 text-pretty text-ink-subtle">
                            {f.description}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </Fieldset>
              )}
            </Panel>
          )}

          <Panel
            title="Axes"
            description="What a child may change. The AI decides how far to go along each, steered by what earlier children scored and how closely they track the parent."
          >
            <div className="flex flex-col gap-4">
              <Chips
                label="Axes"
                size="lg"
                items={AXES.map((a) => ({ value: a, label: AXIS_LABEL[a], title: AXIS_ABOUT[a] }))}
                value={draft.axes}
                onChange={(axes) => set({ axes })}
              />
              <ul className="grid gap-x-6 gap-y-1 text-body-compact text-ink-subtle sm:grid-cols-2">
                {AXES.filter((a) => draft.axes.includes(a)).map((a) => (
                  <li key={a}>
                    <span className="text-ink">{AXIS_LABEL[a]}</span> · {AXIS_ABOUT[a]}
                  </li>
                ))}
              </ul>
              {seesFields && (
                <Fieldset legend="New Fields From">
                  <Chips
                    label="New fields from"
                    items={TIERS.map((t) => ({
                      value: t,
                      label: `${TIER_LABEL[t]} · ${fmt.int(tierCount.get(t) ?? 0)}`,
                    }))}
                    value={draft.tiers}
                    onChange={(tiers) => set({ tiers })}
                  />
                </Fieldset>
              )}
              <Fieldset
                legend="Becomes a Parent Below"
                hint="A submittable child whose daily PnL correlates less than this with the parent becomes a parent too, so the search climbs away from where it began. BRAIN refuses a correlation of 0.7 or more with an Alpha you have submitted unless the Sharpe is 10% higher."
              >
                <Segmented
                  label="Becomes a parent below"
                  items={PROMOTE.map((v) => ({ value: v, label: `Correlation ${v}` }))}
                  value={draft.promoteBelow}
                  onChange={(promoteBelow) => set({ promoteBelow })}
                />
              </Fieldset>
            </div>
          </Panel>

          <Panel title="Settings">
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
                <Fieldset legend="Model">
                  <div className="flex flex-col gap-2">
                    <Select
                      label="Model"
                      items={models.map((m) => ({
                        value: m.ref,
                        label: `${m.id} · ${providerLabel(m.provider)} · ${fmt.int(m.remainingToday)} left today`,
                      }))}
                      value={model}
                      onChange={(v) => set({ model: v })}
                    />
                    <Checkbox
                      label="Only use this model"
                      checked={draft.onlyModel}
                      onChange={(onlyModel) => set({ onlyModel })}
                    />
                    <p className="text-caption text-pretty text-ink-subtle">
                      {draft.onlyModel
                        ? 'When it runs out of requests for the day, the task waits for it.'
                        : "When it runs out of requests for the day or its provider is overloaded, the task carries on with the next model a Key can run. Every running task shares a model's daily requests."}
                    </p>
                  </div>
                </Fieldset>
                <CoresSetting value={cores} onChange={(next) => set({ cores: next })} />
                <SimulationsSetting
                  value={draft.simulations}
                  max={maxSimulations}
                  placeholder="500"
                  onChange={(next) => set({ simulations: next })}
                />
              </div>
              <Field
                label="Direction · optional"
                hint="Every LLM call follows this. Left empty, the AI chooses where to go from what the children score."
              >
                <Textarea
                  rows={3}
                  maxLength={2000}
                  placeholder="e.g. Keep turnover low, and try the idea in Asia."
                  value={idea}
                  onChange={(e) => setIdea(e.target.value)}
                />
              </Field>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Metric
                  boxed
                  label="Markets"
                  value={fmt.int(plan.markets)}
                  hint="Holding its fields"
                />
                <Metric boxed label="Fields" value={fmt.int(fields)} hint="Near its own" />
                <Metric boxed label="Operators" value={fmt.int(plan.operators)} />
                <Metric
                  boxed
                  label="LLM Calls"
                  value={fmt.int(plan.llmCalls)}
                  hint="20 children each"
                />
              </div>
              <p className="text-body-compact text-pretty text-ink-subtle">
                Every child is checked before it waits for cores: settings BRAIN allows, every field
                downloaded in the market it runs in, your account&rsquo;s operators, and something
                changed. One that fails is kept with its reason, and the AI sees why.
              </p>
              {preview.isError && (
                <ErrorNotice error={preview.error} title="Could not plan the task" />
              )}
              {plan.problems.map((m) => (
                <Notice key={m} tone="error" title={m} />
              ))}
              {plan.warnings.map((m) => (
                <Notice key={m} tone="warn" title={m} />
              ))}
              {plan.prompt && (
                <Disclosure summary={`Prompt · ~${fmt.int(plan.prompt.tokens)} tokens`}>
                  <div className="flex flex-col gap-2">
                    <pre className={PRE} role="region" aria-label="System prompt">
                      {plan.prompt.system}
                    </pre>
                    <pre className={PRE} role="region" aria-label="User prompt">
                      {plan.prompt.user}
                    </pre>
                  </div>
                </Disclosure>
              )}
            </div>
          </Panel>
        </div>
      )}
    </Page>
  )
}
