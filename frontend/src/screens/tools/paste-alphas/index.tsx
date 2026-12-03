import { useMutation, useQuery } from '@tanstack/react-query'
import { FileUpIcon, ShuffleIcon, SparklesIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { DEFAULT_TRUNCATION, MAX_DECAY } from '@/api/platform'
import type { Scope } from '@/api/types'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import { useCores } from '@/lib/preferences'
import { DEFAULT_SCOPE, useScopeOptions } from '@/lib/scope'
import { useProviderLabel } from '@/screens/ai/shared'
import { AddTaskButtons, useAddTask } from '@/screens/research-labs/add-task'
import { useLabPreview } from '@/screens/research-labs/lab-task'
import { powerPoolLab } from '@/screens/research-labs/power-pool/api'
import { CoresSetting } from '@/screens/research-labs/task-settings'
import {
  Button,
  Checkbox,
  Empty,
  ErrorNotice,
  Field,
  Fieldset,
  Input,
  Notice,
  Page,
  PageHeader,
  Panel,
  Segmented,
  Textarea,
} from '@/ui/kit'
import { Select } from '@/ui/overlay'
import { ScopePicker } from '@/ui/scope-picker'
import {
  type PastedAlpha,
  type PasteFill,
  type PasteRequest,
  pasteAlphas,
  type ReadAlphas,
} from './api'

const SHOWN: [string, string][] = [
  ['region', 'Region'],
  ['universe', 'Universe'],
  ['delay', 'Delay'],
  ['decay', 'Decay'],
  ['truncation', 'Truncation'],
  ['neutralization', 'Neutralization'],
  ['pasteurization', 'Pasteurization'],
  ['nanHandling', 'NaN Handling'],
  ['maxTrade', 'Max Trade'],
  ['maxPosition', 'Max Position'],
  ['testPeriod', 'Test Period'],
]

const NO_AI = 'no-ai'
const EXPLORE = 'explore'
const RUNS_SHOWN = 4
const DRAWS = [1, 2, 3, 5, 10]
const MAX_FILE_BYTES = 2_000_000

const newSeed = () => Math.floor(Math.random() * 2 ** 31)

function settingsLine(settings: Record<string, unknown>, labels: Record<string, string>) {
  return SHOWN.filter(([key]) => settings[key] != null)
    .map(([key, title]) => `${title} ${labels[key] ?? String(settings[key])}`)
    .join(' · ')
}

function AlphaCard({ alpha }: { alpha: PastedAlpha }) {
  const runs = alpha.runs.length
  const repeat = runs === 0 && alpha.duplicateOf != null
  const blocked = runs === 0 && !repeat
  return (
    <li
      className={cn(
        'rounded-md border p-3',
        runs === 0 ? 'border-hairline bg-surface-1 opacity-70' : 'border-hairline bg-surface-2',
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-medium text-ink">Alpha {fmt.int(alpha.number)}</span>
        {repeat ? (
          <span className="text-body-compact text-ink-subtle">
            Same as Alpha {fmt.int(alpha.duplicateOf)}, run once
          </span>
        ) : blocked ? (
          <span className="text-body-compact text-status-warning">Will not run</span>
        ) : (
          <span className="num text-body-compact text-ink-subtle">
            {fmt.int(runs)} simulation{runs === 1 ? '' : 's'}
          </span>
        )}
      </div>
      {alpha.expression && (
        <pre className="num mt-2 overflow-x-auto rounded-sm border border-hairline bg-canvas p-3 text-body-compact whitespace-pre text-ink-muted">
          {alpha.expression}
        </pre>
      )}
      {!alpha.verbatim && (
        <p className="mt-2 text-body-compact text-pretty text-status-warning">
          Not in the text word for word: the model may have changed it. Check it before it runs.
        </p>
      )}
      {runs > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5">
          {alpha.runs.slice(0, RUNS_SHOWN).map((run) => (
            <li
              key={JSON.stringify(run.settings)}
              className="num text-body-compact text-pretty text-ink-subtle"
            >
              {settingsLine(run.settings, run.labels)}
            </li>
          ))}
          {runs > RUNS_SHOWN && (
            <li className="text-body-compact text-ink-subtle">
              and {fmt.int(runs - RUNS_SHOWN)} more
            </li>
          )}
        </ul>
      )}
      {alpha.explored.length > 0 && (
        <p className="mt-1 text-body-compact text-pretty text-ink-subtle">
          Not in the text, so explored: {alpha.explored.join(', ')}
        </p>
      )}
      {alpha.defaulted.length > 0 && runs > 0 && (
        <p className="mt-1 text-body-compact text-pretty text-ink-subtle">
          Not given, so BRAIN&rsquo;s default: {alpha.defaulted.join(', ')}
        </p>
      )}
      {alpha.categories.length > 2 && (
        <p className="mt-1 text-body-compact text-pretty text-status-warning">
          Reads {alpha.categories.length} Dataset Categories ({alpha.categories.join(', ')}): BRAIN
          counts an Alpha over 2 toward no Genius pyramid, though it still counts toward base
          payment.
        </p>
      )}
      {!repeat &&
        alpha.problems.map((problem) => (
          <p key={problem} className="mt-1 text-body-compact text-pretty text-status-warning">
            {runs > 0 ? `Some settings will not run: ${problem}` : problem}
          </p>
        ))}
    </li>
  )
}

function readSummary(result: ReadAlphas) {
  const found = `${fmt.int(result.alphas.length)} Alpha${result.alphas.length === 1 ? '' : 's'}`
  return result.model
    ? `${found} read by ${result.model} in ${result.seconds.toFixed(1)} s · ${fmt.int(result.tokens)} tokens`
    : `${found} read without AI`
}

export function PasteAlphasScreen() {
  const [text, setText] = useState('')
  const [chosenModel, setModel] = useState<string | null>(null)
  const [read, setRead] = useState<{ text: string; result: ReadAlphas } | null>(null)
  const [market, setMarket] = useState<'explore' | 'choose'>('explore')
  const [scope, setScope] = useState<Scope>(DEFAULT_SCOPE)
  const [neutralization, setNeutralization] = useState(EXPLORE)
  const [decay, setDecay] = useState('')
  const [truncation, setTruncation] = useState('')
  const [draws, setDraws] = useState(1)
  const [everywhere, setEverywhere] = useState(false)
  const [seed, setSeed] = useState(newSeed)
  const [fileError, setFileError] = useState<string | null>(null)
  const [chosenCores, setCores] = useState<number | null>(null)
  const cores = useCores(chosenCores)
  const fileInput = useRef<HTMLInputElement>(null)

  const options = useQuery({
    queryKey: ['power-pool-lab', 'options'],
    queryFn: powerPoolLab.options,
  })
  const models = options.data?.models ?? []
  const providerLabel = useProviderLabel()
  const model =
    chosenModel ??
    (options.data?.defaultModel && models.length > 0 ? options.data.defaultModel : NO_AI)
  const scopeOptions = useScopeOptions(scope)

  const reading = useMutation({
    mutationFn: (body: { text: string; model: string | null }) => pasteAlphas.read(body),
    onSuccess: (result, body) => {
      setRead({ text: body.text, result })
      setSeed(newSeed())
    },
  })
  const trimmed = text.trim()
  const stale = read !== null && read.text !== trimmed

  const decayValue = decay.trim() === '' ? null : Number(decay)
  const decayValid =
    decayValue === null ||
    (Number.isInteger(decayValue) && decayValue >= 0 && decayValue <= MAX_DECAY)
  const truncationValue = truncation.trim() === '' ? null : Number(truncation)
  const truncationValid =
    truncationValue === null ||
    (Number.isFinite(truncationValue) && truncationValue >= 0 && truncationValue <= 1)
  const chosen = market === 'choose'
  const fill: PasteFill = {
    region: chosen ? scope.region : null,
    delay: chosen ? scope.delay : null,
    universe: chosen ? scope.universe : null,
    neutralization: neutralization === EXPLORE ? null : neutralization,
    decay: decayValid ? decayValue : null,
    truncation: truncationValid ? truncationValue : null,
    draws,
    everywhere,
  }
  const alphas = read?.result.alphas ?? []
  const body: PasteRequest = { alphas, fill, cores, seed, source: '' }
  const { preview, current } = useLabPreview('paste-alphas', body, pasteAlphas.preview, {
    enabled: alphas.length > 0,
  })
  const plan = alphas.length > 0 ? preview.data : undefined
  const add = useAddTask(() => pasteAlphas.addTask({ ...body, source: read?.text ?? '' }))

  const blocked = !read
    ? 'Read the text first.'
    : stale
      ? 'The text changed. Read it again.'
      : !decayValid
        ? `Decay must be a whole number from 0 to ${MAX_DECAY}.`
        : !truncationValid
          ? 'Truncation must be a number from 0 to 1.'
          : (plan?.problems[0] ?? (current ? null : 'Planning the simulations.'))
  const unrunnable = plan?.alphas.filter((a) => a.runs.length === 0 && a.duplicateOf == null)
  const repeated = plan?.alphas.filter((a) => a.runs.length === 0 && a.duplicateOf != null)
  const exploring =
    !chosen ||
    neutralization === EXPLORE ||
    decayValue === null ||
    plan?.alphas.some((a) => a.explored.length > 0)

  const upload = async (file: File | undefined) => {
    if (!file) return
    if (file.size > MAX_FILE_BYTES) {
      setFileError(`${file.name} is over 2 MB. Paste the part with the Alphas instead.`)
      return
    }
    setFileError(null)
    setText(await file.text())
  }

  return (
    <Page>
      <PageHeader
        sticky
        title="Paste Alphas"
        description="Simulate the Alphas an AI or a person wrote, in any layout. The text's own Simulation Settings are kept; what it leaves out, you choose or explore."
        actions={
          <AddTaskButtons
            add={add}
            disabled={!plan || plan.simulations === 0 || blocked !== null}
            blocked={blocked}
          />
        }
      />

      <Panel
        title="Text"
        description="Paste what an AI or a person wrote, or upload a .md or .txt file."
        actions={
          <>
            <input
              ref={fileInput}
              type="file"
              accept=".md,.markdown,.txt,text/plain,text/markdown"
              className="hidden"
              onChange={(e) => {
                void upload(e.target.files?.[0])
                e.target.value = ''
              }}
            />
            <Button size="sm" onClick={() => fileInput.current?.click()}>
              <FileUpIcon aria-hidden />
              Upload File
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Textarea
            className="font-mono"
            rows={14}
            spellCheck={false}
            aria-label="Text with Alphas"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {fileError && <Notice tone="warn" title={fileError} />}
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Read With">
              <Select
                label="Read With"
                items={[
                  ...models.map((m) => ({
                    value: m.ref,
                    label: `${m.id} · ${providerLabel(m.provider)} · ${fmt.int(m.remainingToday)} left today`,
                  })),
                  { value: NO_AI, label: 'No AI · only the "Alpha Expression:" layout' },
                ]}
                value={model}
                onChange={setModel}
              />
            </Field>
            <Button
              variant="primary"
              disabled={!trimmed}
              loading={reading.isPending}
              onClick={() =>
                reading.mutate({ text: trimmed, model: model === NO_AI ? null : model })
              }
            >
              <SparklesIcon aria-hidden />
              Read Alphas
            </Button>
            {read && !stale && (
              <span className="num text-body-compact text-ink-subtle">
                {readSummary(read.result)}
              </span>
            )}
          </div>
          {options.isSuccess && models.length === 0 && (
            <p className="text-body-compact text-pretty text-ink-subtle">
              With no model set up, only text in the shape Copy Alphas writes can be read. Set one
              up under LLM Integration to read any layout.
            </p>
          )}
          {stale && (
            <Notice tone="warn" title="The text changed since it was read">
              Read it again to use the changes.
            </Notice>
          )}
          {reading.isError && <ErrorNotice error={reading.error} title="Could not read the text" />}
          {read?.result.problems.map((problem) => (
            <Notice key={problem} tone="warn" title={problem} />
          ))}
        </div>
      </Panel>

      {alphas.length > 0 && (
        <Panel
          title="Settings"
          description="For what the text leaves out. Explore draws them for each Alpha: a market that holds all its data fields, a Neutralization other than None, and a Decay."
          actions={
            exploring && (
              <Button size="sm" variant="ghost" onClick={() => setSeed(newSeed())}>
                <ShuffleIcon aria-hidden />
                Draw Again
              </Button>
            )
          }
        >
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
              <Fieldset legend="Market">
                <div className="flex flex-col gap-2">
                  <Segmented
                    label="Market"
                    items={[
                      { value: 'explore', label: 'Explore' },
                      { value: 'choose', label: 'Choose' },
                    ]}
                    value={market}
                    onChange={setMarket}
                  />
                  {chosen && (
                    <ScopePicker
                      scope={scope}
                      onChange={(change) => setScope((prev) => ({ ...prev, ...change }))}
                    />
                  )}
                </div>
              </Fieldset>
              <Fieldset legend="Neutralization">
                <Select
                  label="Neutralization"
                  items={[{ value: EXPLORE, label: 'Explore' }, ...scopeOptions.neutralizations]}
                  value={neutralization}
                  onChange={setNeutralization}
                />
              </Fieldset>
              <Field label="Decay" error={decayValid ? undefined : `0 to ${MAX_DECAY}`}>
                <Input
                  type="number"
                  min={0}
                  max={MAX_DECAY}
                  placeholder="Explore"
                  value={decay}
                  onChange={(e) => setDecay(e.target.value)}
                  className="w-28"
                />
              </Field>
              <Field label="Truncation" error={truncationValid ? undefined : '0 to 1'}>
                <Input
                  type="number"
                  min={0}
                  max={1}
                  step={0.01}
                  placeholder={`${DEFAULT_TRUNCATION} default`}
                  value={truncation}
                  onChange={(e) => setTruncation(e.target.value)}
                  className="w-32"
                />
              </Field>
              <Fieldset legend="Runs per Alpha">
                <Segmented
                  label="Runs per Alpha"
                  items={DRAWS.map((n) => ({ value: n, label: String(n) }))}
                  value={draws}
                  onChange={setDraws}
                />
              </Fieldset>
            </div>
            <Checkbox
              label="Use these over the text's own settings too"
              checked={everywhere}
              onChange={setEverywhere}
            />
            <p className="text-body-compact text-pretty text-ink-subtle">
              Runs per Alpha is how many different settings each Alpha is drawn at where anything is
              explored. A range in the text, such as Decay 4–6, runs once per value.
            </p>
          </div>
        </Panel>
      )}

      {preview.isError && alphas.length > 0 && (
        <ErrorNotice error={preview.error} title="Could not plan the simulations" />
      )}

      {plan && (
        <Panel
          title="Alphas"
          description={
            plan.simulations > 0
              ? `${fmt.int(plan.simulations)} simulations from ${fmt.int(plan.alphas.length - (unrunnable?.length ?? 0) - (repeated?.length ?? 0))} of ${fmt.int(plan.alphas.length)} Alphas, packed into ${fmt.int(plan.batches)} Multi-Simulation${plan.batches === 1 ? '' : 's'}, the slowest markets first.`
              : `${fmt.int(plan.alphas.length)} found, none of which can run as they are.`
          }
          actions={<CoresSetting value={cores} onChange={setCores} />}
        >
          <div className="flex flex-col gap-4">
            {plan.problems.map((problem) => (
              <Notice key={problem} tone="warn">
                {problem}
              </Notice>
            ))}
            {((unrunnable?.length ?? 0) > 0 || (repeated?.length ?? 0) > 0) && (
              <p className="text-body-compact text-ink-subtle">
                {[
                  unrunnable?.length &&
                    `${fmt.int(unrunnable.length)} will not run, each with its reason below`,
                  repeated?.length &&
                    `${fmt.int(repeated.length)} repeat an earlier one and run once`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
                .
              </p>
            )}
            {plan.alphas.length === 0 ? (
              <Empty title="No Alphas found" />
            ) : (
              <ul className="flex flex-col gap-3">
                {plan.alphas.map((alpha) => (
                  <AlphaCard key={alpha.number} alpha={alpha} />
                ))}
              </ul>
            )}
            <p className="text-body-compact text-pretty text-ink-subtle">
              When the task has run, <span className="text-ink">Copy Alphas</span> on it in Tasks
              copies the results back, each with how BRAIN&rsquo;s checks judged it, ready for the
              next round with your AI.
            </p>
          </div>
        </Panel>
      )}
    </Page>
  )
}
