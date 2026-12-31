import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckIcon, ClipboardListIcon, CopyIcon, SendIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { type SpcEntry, type SpcEntrySummary, spc } from '@/api/core'
import { errorMessage } from '@/api/http'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import {
  Badge,
  Button,
  Empty,
  ErrorNotice,
  Input,
  Page,
  PageHeader,
  Panel,
  Skeleton,
} from '@/ui/kit'
import { Confirm } from '@/ui/overlay'

const SUBMISSIONS_KEY = ['spc-submissions']
const SHOWN_FIELDS = [
  'status',
  'weight',
  'updateFrequency',
  'modelFamily',
  'dateCreated',
  'createdAt',
]

function useSubmissions() {
  return useQuery({ queryKey: SUBMISSIONS_KEY, queryFn: spc.submissions, retry: false })
}

function useSubmittedNames() {
  const rows = useSubmissions().data?.submissions ?? []
  return new Set(rows.map((row) => String(row['name'] ?? '')))
}

function useCopy(text: string) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      },
      () => toast.error('Could not copy. Select the text and copy it by hand.'),
    )
  }
  return { copied, copy }
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useCopy(text)
  return (
    <Button size="sm" variant={copied ? 'secondary' : 'primary'} onClick={copy}>
      {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      {copied ? 'Copied' : label}
    </Button>
  )
}

function FormField({ label, value }: { label: string; value: string }) {
  const { copied, copy } = useCopy(value)
  return (
    <div className="flex min-w-0 items-center gap-3 border-b border-hairline py-2 last:border-b-0">
      <span className="w-36 shrink-0 text-body-compact text-ink-subtle">{label}</span>
      <code className="num min-w-0 flex-1 break-words text-body text-ink">{value}</code>
      <Button
        size="icon-sm"
        variant="ghost"
        onClick={copy}
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        title={copied ? 'Copied' : `Copy ${label}`}
      >
        {copied ? <CheckIcon className="text-pnl-positive-text" /> : <CopyIcon />}
      </Button>
    </div>
  )
}

function TextBlock({
  title,
  description,
  text,
}: {
  title: string
  description: string
  text: string
}) {
  return (
    <Panel
      title={title}
      description={description}
      actions={<CopyButton text={text} label={`Copy ${title}`} />}
    >
      <pre className="num max-h-96 overflow-auto rounded-sm border border-hairline bg-surface-2 p-3 text-body-compact leading-relaxed break-words whitespace-pre-wrap text-ink">
        {text}
      </pre>
    </Panel>
  )
}

function SubmitEntry({ slug, entry: e }: { slug: string; entry: SpcEntry }) {
  const queryClient = useQueryClient()
  const submitted = useSubmittedNames()
  const [open, setOpen] = useState(false)
  const submit = useMutation({
    mutationFn: () => spc.submit(slug),
    onSuccess: () => {
      toast.success(`Submitted ${e.name} to BRAIN`)
      void queryClient.invalidateQueries({ queryKey: SUBMISSIONS_KEY })
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => setOpen(false),
  })
  if (submitted.has(e.name)) return <Badge tone="profit">On BRAIN</Badge>
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        <SendIcon aria-hidden />
        Submit to BRAIN
      </Button>
      <Confirm
        open={open}
        onOpenChange={setOpen}
        title={`Submit ${e.name}?`}
        confirmLabel="Submit to BRAIN"
        pending={submit.isPending}
        onConfirm={() => submit.mutate()}
      >
        BRAIN runs it {e.frequency.toLowerCase()} on {e.modelVersion} at weight{' '}
        {e.weight.toFixed(2)}. Its text cannot be edited afterwards, and it counts toward BRAIN's 50
        submissions a day; withdrawing it later means setting its weight to 0.
      </Confirm>
    </>
  )
}

function EntryDetail({ slug }: { slug: string }) {
  const entry = useQuery({ queryKey: ['spc', slug], queryFn: () => spc.entry(slug) })
  if (entry.isError) return <ErrorNotice error={entry.error} title="Could not read this entry" />
  if (entry.isPending) return <Skeleton label="Reading the entry" />
  const e = entry.data
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Panel
        title={e.name}
        description={`${fmt.int(e.instruments)} instruments · ${fmt.int(e.characters)} characters · prepared ${fmt.dateTime(e.updatedAt)}`}
        actions={<SubmitEntry slug={slug} entry={e} />}
      >
        <FormField label="Prompt Name" value={e.name} />
        <FormField label="Model" value={e.model} />
        <FormField label="Model Version" value={e.modelVersion} />
        <FormField label="Update Frequency" value={e.frequency} />
        <FormField label="Weight" value={e.weight.toFixed(2)} />
      </Panel>
      <TextBlock
        title="Prompt Text"
        description="The prompt exactly as it was tested."
        text={e.prompt}
      />
      <TextBlock
        title="Sample Output"
        description="One line of JSON from the test run. Paste it as copied."
        text={e.sampleOutput}
      />
    </div>
  )
}

function EntryList({
  entries,
  selected,
  onSelect,
}: {
  entries: SpcEntrySummary[]
  selected: string
  onSelect: (slug: string) => void
}) {
  const submitted = useSubmittedNames()
  return (
    <Panel title="Entries" bodyClassName="p-2">
      <ul className="flex flex-col gap-1">
        {entries.map((e) => (
          <li key={e.slug}>
            <button
              type="button"
              onClick={() => onSelect(e.slug)}
              aria-current={e.slug === selected ? 'true' : undefined}
              className={cn(
                'flex w-full min-w-0 flex-col gap-1 rounded-sm px-3 py-2 text-left transition-colors hover:bg-surface-2',
                e.slug === selected && 'bg-surface-3',
              )}
            >
              <span className="text-body break-words text-ink">{e.name}</span>
              <span className="flex flex-wrap items-center gap-1.5 text-body-compact text-ink-subtle">
                <Badge>{fmt.int(e.instruments)} names</Badge>
                {submitted.has(e.name) && <Badge tone="profit">On BRAIN</Badge>}
                {e.frequency} · {fmt.ago(e.updatedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

function WeightEditor({ id, name, weight }: { id: string; name: string; weight: number }) {
  const queryClient = useQueryClient()
  const [typed, setTyped] = useState<string | null>(null)
  const draft = typed ?? weight.toFixed(2)
  const value = Number(draft)
  const valid = draft.trim() !== '' && value >= 0 && value <= 1
  const save = useMutation({
    mutationFn: () => spc.setWeight(id, value),
    onSuccess: () => {
      toast.success(`${name}: weight ${value.toFixed(2)} from its next cycle`)
      setTyped(null)
      void queryClient.invalidateQueries({ queryKey: SUBMISSIONS_KEY })
    },
    onError: (error) => toast.error(errorMessage(error)),
  })
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid) save.mutate()
      }}
    >
      <Input
        type="number"
        min={0}
        max={1}
        step={0.01}
        className="h-7 w-20 text-right"
        aria-label={`Weight for ${name}`}
        aria-invalid={!valid}
        value={draft}
        disabled={save.isPending}
        onChange={(event) => setTyped(event.currentTarget.value)}
      />
      <Button
        size="sm"
        type="submit"
        disabled={!valid || typed === null || value === weight || save.isPending}
      >
        Save
      </Button>
    </form>
  )
}

function BrainSubmissions() {
  const list = useSubmissions()
  const rows = list.data?.submissions ?? []
  return (
    <Panel
      title="On BRAIN"
      description="Your SPC prompts as BRAIN reports them. A new weight applies from the prompt's next cycle; 0 withdraws it."
    >
      {list.isError ? (
        <ErrorNotice error={list.error} title="Could not read your SPC submissions" />
      ) : list.isPending ? (
        <Skeleton label="Reading your SPC submissions" />
      ) : rows.length === 0 ? (
        <Empty
          icon={<ClipboardListIcon />}
          title="BRAIN lists no SPC prompt for this account yet."
        />
      ) : (
        <ul className="flex flex-col">
          {rows.map((row, i) => (
            <li
              key={String(row['id'] ?? i)}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-hairline py-2 last:border-b-0"
            >
              <span className="text-body break-words text-ink">{String(row['name'] ?? '—')}</span>
              <span className="flex flex-wrap items-center gap-3">
                <span className="num text-body-compact text-ink-subtle">
                  {SHOWN_FIELDS.filter((k) => row[k] != null)
                    .map((k) => String(row[k]))
                    .join(' · ')}
                </span>
                {row['id'] != null && (
                  <WeightEditor
                    id={String(row['id'])}
                    name={String(row['name'] ?? row['id'])}
                    weight={Number(row['weight'] ?? 0)}
                  />
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

export function SpcScreen() {
  const list = useQuery({ queryKey: ['spc'], queryFn: spc.entries })
  const entries = list.data?.entries ?? []
  const [picked, setPicked] = useState<string | null>(null)
  const selected = entries.find((e) => e.slug === picked)?.slug ?? entries[0]?.slug

  return (
    <Page>
      <PageHeader
        title="SPC Prompts"
        description="Prompts prepared for the Systematic Predictions Challenge, each with the sample output it was tested with. Submit one from here, or copy its fields into BRAIN's Submission page."
      />
      {list.isError && <ErrorNotice error={list.error} title="Could not read SPC entries" />}
      {list.isPending ? (
        <Skeleton label="Reading SPC entries" />
      ) : !selected ? (
        <Panel>
          <Empty icon={<ClipboardListIcon />} title="No SPC entry is prepared yet.">
            Entries appear here when research writes them to {list.data?.folder}.
          </Empty>
        </Panel>
      ) : (
        <div className="grid min-w-0 gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <EntryList entries={entries} selected={selected} onSelect={setPicked} />
          <EntryDetail slug={selected} />
        </div>
      )}
      <BrainSubmissions />
    </Page>
  )
}
