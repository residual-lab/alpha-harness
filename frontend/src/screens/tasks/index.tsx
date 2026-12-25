import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import {
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { errorMessage } from '@/api/http'
import { SUPER_ALPHA_SLOTS } from '@/api/platform'
import { copyFromWorker, copyText } from '@/lib/clipboard'
import { cn } from '@/lib/cn'
import { DASH, fmt } from '@/lib/format'
import { useNow } from '@/lib/now'
import { useRefetchOn } from '@/lib/ws'
import {
  AlphaTable,
  type AlphaTableRow,
  fromRanked,
  option,
  PASSING_ROW,
} from '@/screens/alpha-table'
import { DatasetChips, useDatasetTree } from '@/screens/data/dataset-chips'
import { alphaIds, useDetailSheet } from '@/screens/pool/detail'
import { MAX_SIMULATIONS } from '@/screens/research-labs/lab-task'
import { type LabTask, labTasks, type RankedAlpha, TOP_LIMIT } from '@/screens/tasks/api'
import { TASK_OFFER, taskStatus } from '@/screens/tasks/columns'
import type { resultsMarkdown } from '@/screens/tasks/copy'
import { SubmittableAlphas } from '@/screens/tasks/submittable'
import { pasteAlphas } from '@/screens/tools/paste-alphas/api'
import {
  Badge,
  Button,
  cutoffTone,
  Disclosure,
  Empty,
  ErrorNotice,
  Field,
  Fieldset,
  figureTone,
  Input,
  LINK,
  type Limits,
  Metric,
  Notice,
  Page,
  PageHeader,
  Panel,
  Progress,
  Segmented,
  TEXT_TONE,
} from '@/ui/kit'
import { Confirm, Dialog, Menu } from '@/ui/overlay'
import { type Column, DataTable } from '@/ui/table'

const SETTINGS_SAMPLER = 'settings-sampler'
const PASTE_ALPHAS = 'paste-alphas'
const ONE_ALPHA = new Set(['correlation-breaker', 'fields-sampler', 'remix'])
const REPLACES_REUSED = new Set(['search', 'template', 'ga', 'power-pool', 'remix'])

const objective = (task: LabTask) =>
  option('Summary', 'value', task.objectiveLabel, {
    width: '112px',
    align: 'right',
    value: (r) => r.value,
    cell: (r) => (
      <span className={cn('num', TEXT_TONE[objectiveTone(task, r.value, r.limits)])}>
        {fmt.ratio(r.value)}
      </span>
    ),
  })

const objectiveTone = (task: LabTask, v: number | null | undefined, limits?: Limits) =>
  task.objectiveLabel === 'Sharpe' ? figureTone('sharpe', v, limits) : cutoffTone(v)

const samplerDefaults = (task: LabTask) => [
  'trial',
  'region',
  'delay',
  'universe',
  'neutralization',
  'investability',
  ...(task.truncationAgent ? ['truncation'] : []),
  ...(task.decays?.length ? ['decay', 'turnover'] : []),
  'sharpe',
  'afterCostSharpe',
]

const TOP_DEFAULTS = [
  'expression',
  'value',
  'universe',
  'neutralization',
  'sharpe',
  'fitness',
  'turnover',
  'testSharpe',
]

const TASK_DETAIL = 'task-detail'

type Act = { action: 'runAll' } | { action: 'run' | 'pause' | 'stop' | 'remove'; task: LabTask }

export function TasksScreen() {
  const queryClient = useQueryClient()
  const list = useQuery({ queryKey: ['lab-tasks'], queryFn: labTasks.list })
  useRefetchOn('simulations', ['lab-tasks'], 5_000, { exact: true })
  const [editing, setEditing] = useState<LabTask | null>(null)
  const [renaming, setRenaming] = useState<LabTask | null>(null)
  const [confirming, setConfirming] = useState<Act | null>(null)
  const detail = useDetailSheet()
  const search = useSearch({ from: '/tasks/' })
  const navigate = useNavigate({ from: '/tasks/' })
  const view = search.view ?? 'tasks'
  const selectedId = search.task ?? null
  const setView = (next: 'tasks' | 'submittable') =>
    void navigate({
      search: ({ view: _, ...s }) => (next === 'submittable' ? { ...s, view: next } : s),
      replace: true,
    })
  const chose = useRef(search.task !== undefined)
  const setSelectedId = (task: number | null) => {
    chose.current = true
    void navigate({
      search: ({ task: _, ...s }) => (task === null ? s : { ...s, task }),
      replace: true,
    })
  }

  const running = list.data?.tasks.find((t) => t.status === 'RUNNING')?.id ?? null
  useEffect(() => {
    if (running != null && selectedId === null && !chose.current)
      void navigate({ search: (s) => ({ ...s, task: running }), replace: true })
  }, [running, selectedId, navigate])

  const act = useMutation({
    meta: { inline: true },
    mutationFn: async (a: Act) => {
      if (a.action === 'runAll') await labTasks.runAll()
      else if (a.action === 'run')
        await labTasks.run(a.task.id, a.task.resourceRetries || undefined)
      else await labTasks[a.action](a.task.id)
    },
    onSuccess: () => {
      setConfirming(null)
      for (const key of [['lab-tasks'], ['bar'], ['today'], ['simulations']])
        void queryClient.invalidateQueries({ queryKey: key })
    },
  })

  const ask = (a: Act) => {
    act.reset()
    setConfirming(a)
  }

  const all = list.data?.tasks ?? []
  const slots = list.data?.slots ?? 8
  const open = all.filter((t) => t.status !== 'COMPLETE' && t.status !== 'FAILED')
  const total = (tasks: LabTask[], pick: (t: LabTask) => number) =>
    tasks.reduce((n, t) => n + pick(t), 0)
  const runningCores = total(
    open.filter((t) => t.status === 'RUNNING'),
    (t) => t.cores,
  )
  const assignedCores = total(
    open.filter((t) => t.status === 'RUNNING' || t.status === 'QUEUED'),
    (t) => t.cores,
  )
  const waiting = all.filter((t) => t.status === 'QUEUED').length
  const fresh = all.filter((t) => t.status === 'IDLE').length
  const selected = all.find((t) => t.id === selectedId) ?? null
  const copy = confirming ? confirmCopy(confirming, fresh) : null

  const columns: Column<LabTask>[] = [
    {
      key: 'task',
      header: 'Task',
      width: 'minmax(220px,2fr)',
      cell: (t) => (
        <span className="block min-w-0 truncate" title={t.datasetIds.join(', ')}>
          <span className="text-ink">
            {t.name ?? (
              <>
                {t.labName}
                {t.templateName ? ` · ${t.templateName}` : ''}
              </>
            )}
          </span>
          <span className="text-ink-subtle">
            {t.name && ` · ${t.labName}${t.templateName ? ` · ${t.templateName}` : ''}`}
            {t.lab === SETTINGS_SAMPLER ? (
              <>
                {t.alphaId && (
                  <>
                    {' · '}
                    <span className="num">{t.alphaId}</span>
                  </>
                )}
                {' · '}
                <span className="num">{fmt.int(t.markets)}</span>
                {t.markets === 1 ? ' Market' : ' Markets'}
              </>
            ) : (
              <>
                {' · '}
                <span className="num">{`${t.region} D${t.delay}`}</span>
                {(t.seeds > 0 || t.datasetIds.length > 0) && (
                  <>
                    {' · '}
                    <span className="num">
                      {fmt.int(t.seeds > 0 ? t.seeds : t.datasetIds.length)}
                    </span>
                    {t.seeds > 0 ? ' seeds' : t.datasetIds.length === 1 ? ' dataset' : ' datasets'}
                  </>
                )}
              </>
            )}
          </span>
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: '124px',
      cell: (t) => <TaskBadge task={t} />,
    },
    {
      key: 'cores',
      header: 'Cores',
      width: '64px',
      align: 'right',
      cell: (t) => fmt.int(t.cores),
    },
    {
      key: 'simulations',
      header: 'Simulations',
      width: 'minmax(220px,1.5fr)',
      cell: (t) => {
        const replaces = REPLACES_REUSED.has(t.lab)
        const done = replaces ? t.simulated : t.simulated + t.cached
        const ended = t.status === 'COMPLETE' || t.status === 'FAILED'
        const short = replaces && ended && t.simulated < t.target
        return (
          <span className="flex w-full min-w-0 items-center gap-2">
            <Progress
              className="flex-1"
              value={t.target > 0 ? Math.min(1, done / t.target) : 0}
              label="Simulated"
            />
            <span className="num shrink-0 text-body-compact">
              {fmt.int(done)} / {fmt.int(t.target)}
              {t.cached > 0 && (
                <span
                  className="text-ink-subtle"
                  title="Simulated before, so read back from BRAIN's earlier result without spending quota or adding a new Alpha on BRAIN"
                >
                  {' '}
                  · {replaces ? '+' : ''}
                  {fmt.int(t.cached)} reused
                </span>
              )}
              {short && (
                <span
                  className="text-ink-subtle"
                  title={t.message || 'Stopped before reaching its target.'}
                >
                  {' '}
                  · {t.stopping ? 'stopped' : 'ended early'}
                </span>
              )}
            </span>
          </span>
        )
      },
    },
    {
      key: 'best',
      header: 'Best',
      width: '96px',
      align: 'right',
      cell: (t) => (
        <span title={t.objectiveLabel} className={TEXT_TONE[objectiveTone(t, t.best)]}>
          {fmt.ratio(t.best)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: '',
      width: '186px',
      align: 'right',
      cell: (t) => (
        <Actions
          task={t}
          busy={
            act.isPending && act.variables.action !== 'runAll' && act.variables.task.id === t.id
          }
          onAct={(action) =>
            action === 'pause' || (action === 'run' && !t.resourceRetries)
              ? act.mutate({ action, task: t })
              : ask({ action, task: t })
          }
          onEdit={() => setEditing(t)}
          onRename={() => setRenaming(t)}
        />
      ),
    },
  ]

  return (
    <Page>
      <PageHeader
        title="Tasks"
        actions={
          <>
            <Segmented
              label="View"
              items={[
                { value: 'tasks', label: 'Tasks' },
                { value: 'submittable', label: 'Submittable Alphas' },
              ]}
              value={view}
              onChange={setView}
            />
            <Button
              variant="primary"
              disabled={fresh === 0}
              onClick={() => ask({ action: 'runAll' })}
            >
              <PlayIcon />
              Run All
            </Button>
          </>
        }
      />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric
          boxed
          label="Running Cores"
          value={list.isPending ? DASH : `${fmt.int(runningCores)} / ${fmt.int(slots)}`}
        />
        <Metric
          boxed
          label="Cores Assigned"
          value={list.isPending ? DASH : fmt.int(assignedCores)}
          tone={assignedCores > slots ? 'warn' : 'neutral'}
          hint={waiting > 0 ? `${fmt.int(waiting)} waiting` : undefined}
        />
        <Metric
          boxed
          label="Simulations Assigned"
          value={list.isPending ? DASH : fmt.int(total(open, (t) => t.target))}
        />
        <Metric
          boxed
          label="Simulated"
          value={list.isPending ? DASH : fmt.int(total(open, (t) => t.simulated))}
        />
      </div>
      {list.isError && all.length > 0 && (
        <ErrorNotice error={list.error} title="Could not load tasks" />
      )}
      {act.isError && confirming === null && <ErrorNotice error={act.error} />}

      {view === 'submittable' ? (
        <SubmittableAlphas onOpenAlpha={detail.open} openAlpha={detail.openId} />
      ) : (
        <Panel>
          {list.data && all.length === 0 ? (
            <Empty title="No tasks yet">
              <Link to="/labs" className={LINK}>
                Open Research Labs
              </Link>
            </Empty>
          ) : (
            <DataTable
              label="Tasks"
              rows={all}
              columns={columns}
              rowKey={(t) => String(t.id)}
              activeKey={selectedId === null ? null : String(selectedId)}
              onRowClick={(t) => {
                if (t.id === selectedId) {
                  setSelectedId(null)
                  return
                }
                setSelectedId(t.id)
                requestAnimationFrame(() =>
                  document
                    .getElementById(TASK_DETAIL)
                    ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
                )
              }}
              {...(selected ? { maxHeight: '36vh' } : {})}
              loading={list.isPending}
              error={list.error}
            />
          )}
        </Panel>
      )}
      {view === 'tasks' && selected && (
        <div id={TASK_DETAIL} className="scroll-mt-4">
          <TaskDetail
            task={selected}
            onOpenAlpha={detail.open}
            openAlpha={detail.openId}
            onClose={() => setSelectedId(null)}
          />
        </div>
      )}

      {editing && (
        <EditTask key={editing.id} task={editing} slots={slots} onClose={() => setEditing(null)} />
      )}
      {renaming && (
        <RenameTask key={renaming.id} task={renaming} onClose={() => setRenaming(null)} />
      )}
      {detail.sheet}
      <Confirm
        open={confirming !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) {
            setConfirming(null)
            act.reset()
          }
        }}
        title={copy?.title ?? ''}
        confirmLabel={copy?.label ?? 'Confirm'}
        danger={confirming?.action === 'stop' || confirming?.action === 'remove'}
        pending={act.isPending}
        onConfirm={() => confirming && act.mutate(confirming)}
      >
        {copy?.body}
        {act.isError && <ErrorNotice error={act.error} className="mt-3" />}
      </Confirm>
    </Page>
  )
}

function confirmCopy(a: Act, fresh: number): { title: string; label: string; body?: string } {
  switch (a.action) {
    case 'run':
      return {
        title: 'Retry individual simulations?',
        label: 'Retry individually',
        body: `Retry up to ${fmt.int(a.task.resourceRetries)} simulations from batches that hit a resource limit or were cancelled by BRAIN. Each new simulation uses daily quota. The task keeps its original target and failure history.`,
      }
    case 'runAll':
      return {
        title: `Run ${fmt.int(fresh)} ${fresh === 1 ? 'task' : 'tasks'}?`,
        label: 'Run All',
      }
    case 'stop':
      if (a.task.stopping)
        return {
          title: 'Force this task to stop?',
          label: 'Force Stop',
          body: 'It is waiting on simulations that have not come back. Forcing cancels what it can on BRAIN, ends the task and frees its cores. Any simulation that finishes anyway is still kept in Alphas.',
        }
      return {
        title: 'Stop this task?',
        label: 'Stop Task',
        body: 'Simulations already sent finish and are kept; the rest come off the queue.',
      }
    default:
      return {
        title: 'Remove this task?',
        label: 'Remove Task',
        body: 'The Alphas it found stay in Alphas.',
      }
  }
}

function TaskBadge({ task }: { task: LabTask }) {
  const { label, tone } = taskStatus(task)
  const why = (task.status === 'PAUSED' || task.status === 'FAILED') && task.message
  return (
    <Badge tone={tone} {...(why ? { title: why } : {})}>
      {why && <TriangleAlertIcon className="size-3" aria-hidden />}
      {label}
    </Badge>
  )
}

const RUN_LABEL = { IDLE: 'Run', PAUSED: 'Resume', FAILED: 'Retry' } as const

function Actions({
  task,
  busy,
  onAct,
  onEdit,
  onRename,
}: {
  task: LabTask
  busy: boolean
  onAct: (action: 'run' | 'pause' | 'stop' | 'remove') => void
  onEdit: () => void
  onRename: () => void
}) {
  const { status, stopping } = task
  const finished = status === 'COMPLETE' || status === 'FAILED'
  return (
    <span
      role="group"
      aria-label="Task actions"
      className="flex items-center justify-end gap-0.5"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {(status === 'IDLE' || status === 'PAUSED' || status === 'FAILED') && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={task.resourceRetries ? 'Retry individually' : RUN_LABEL[status]}
          title={task.resourceRetries ? 'Retry individually' : RUN_LABEL[status]}
          loading={busy}
          onClick={() => onAct('run')}
        >
          <PlayIcon />
        </Button>
      )}
      {(status === 'RUNNING' || status === 'QUEUED') && !stopping && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Pause"
          title="Pause"
          loading={busy}
          onClick={() => onAct('pause')}
        >
          <PauseIcon />
        </Button>
      )}
      {(status === 'RUNNING' || status === 'PAUSED' || status === 'QUEUED') && (
        <Button
          size="icon-sm"
          variant={stopping ? 'danger' : 'ghost'}
          aria-label={stopping ? 'Force stop' : 'Stop'}
          title={stopping ? 'Force stop' : 'Stop'}
          onClick={() => onAct('stop')}
        >
          <SquareIcon />
        </Button>
      )}
      {!finished && !stopping && (
        <Button size="icon-sm" variant="ghost" aria-label="Edit" title="Edit" onClick={onEdit}>
          <PencilIcon />
        </Button>
      )}
      {status !== 'RUNNING' && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Remove"
          title="Remove"
          onClick={() => onAct('remove')}
        >
          <Trash2Icon />
        </Button>
      )}
      <TaskActionsMenu task={task} onRename={onRename} />
    </span>
  )
}

function TaskActionsMenu({ task, onRename }: { task: LabTask; onRename: () => void }) {
  return (
    <Menu
      trigger={
        <Button size="icon-sm" variant="ghost" aria-label={`More actions for task ${task.id}`}>
          <EllipsisIcon />
        </Button>
      }
      items={[{ label: 'Rename', onClick: onRename }]}
    />
  )
}

function TaskDetail({
  task,
  onOpenAlpha,
  openAlpha,
  onClose,
}: {
  task: LabTask
  onOpenAlpha: (alphaId: string, ids?: string[]) => void
  openAlpha: string | null
  onClose: () => void
}) {
  const top = useQuery({
    queryKey: ['lab-task-top', task.id],
    queryFn: () => labTasks.top(task.id, TOP_LIMIT),
  })
  useRefetchOn('studies', ['lab-task-top', task.id], 10_000, { exact: true })
  const found = top.data ?? []
  const awaitingFull = (r: RankedAlpha | AlphaTableRow) => r.quick && r.refusedBy?.length === 0
  const verdict = (r: AlphaTableRow) =>
    r.submittable || r.pending ? PASSING_ROW : awaitingFull(r) ? '' : 'bg-pnl-negative-tint'
  const rows = useMemo(() => found.map(fromRanked), [found])

  const done = task.status === 'COMPLETE' || task.status === 'FAILED'
  const pending = found.filter((r) => r.pending).length
  const green = found.filter((r) => r.submittable || r.pending).length
  const erroredRows = found.filter((r) => r.errored && !(r.submittable || r.pending)).length
  const errors = erroredRows + task.failed
  const red = found.length - green - erroredRows - found.filter(awaitingFull).length

  const title = [
    task.name,
    task.labName,
    task.templateName,
    task.lab === SETTINGS_SAMPLER
      ? task.alphaId
      : task.lab === PASTE_ALPHAS
        ? null
        : `${task.region} D${task.delay}`,
  ]
    .filter(Boolean)
    .join(' · ')
  const description =
    task.lab === SETTINGS_SAMPLER
      ? `${fmt.int(task.markets)} Markets · Decay ${task.decays?.length ? task.decays.join(', ') : (task.decay ?? DASH)} · ${task.truncationAgent ? 'Truncation Agent' : `Truncation ${task.truncation ?? DASH}`} · NaN Handling ${task.nanHandling ?? DASH}${task.visualization ? ' · Visualization On' : ''}`
      : task.lab === 'super-alpha'
        ? `${task.universe ?? DASH} · SuperAlphas from your submitted Alphas`
        : task.lab === PASTE_ALPHAS
          ? `${fmt.int(task.target)} pasted Alphas · ${fmt.int(task.markets)} Markets`
          : ONE_ALPHA.has(task.lab)
            ? `${task.alphaId || DASH} · ${task.universe ?? DASH} · Decay ${task.decay ?? DASH}`
            : task.seeds > 0
              ? `${task.universe ?? DASH} · ${fmt.int(task.seeds)} seeds · Population ${fmt.int(task.population)} · Mutation ${fmt.pct(task.mutationRate, 0)}`
              : `Decay ${task.decays?.length ? task.decays.join(', ') : (task.decay ?? DASH)} · ${fmt.int(task.fields)} fields`
  const copyResults = () =>
    copyFromWorker<typeof resultsMarkdown>(
      new Worker(new URL('./copy.worker.ts', import.meta.url), { type: 'module' }),
      task,
      found,
    ).then(
      () => toast.success(`Copied ${fmt.int(found.length)} results`),
      (e: unknown) => toast.error(errorMessage(e)),
    )
  const copyAlphas = useMutation({
    mutationFn: () =>
      copyText(
        () => pasteAlphas.copy(task.id),
        ({ text }) => text,
      ),
    onSuccess: ({ alphas, failed, waiting, downloading }) => {
      toast.success(
        `Copied ${fmt.int(alphas)} Alpha${alphas === 1 ? '' : 's'}` +
          (failed ? ` and ${fmt.int(failed)} failed simulation${failed === 1 ? '' : 's'}` : ''),
      )
      const notes = [
        waiting > 0 && `${fmt.int(waiting)} not back from BRAIN yet, so left out.`,
        downloading > 0 &&
          `PnL is still downloading for ${fmt.int(downloading)}, so their K-Ratio and correlations read "—".`,
      ].filter(Boolean)
      if (notes.length) toast.info(`${notes.join(' ')} Copy again in a few minutes.`)
    },
    onError: (e: unknown) => toast.error(errorMessage(e)),
  })

  return (
    <Panel
      title={title}
      description={description}
      actions={
        <>
          {task.lab === PASTE_ALPHAS ? (
            <Button
              size="sm"
              variant="ghost"
              loading={copyAlphas.isPending}
              disabled={task.simulated + task.cached === 0}
              onClick={() => copyAlphas.mutate()}
            >
              {!copyAlphas.isPending && <CopyIcon />}
              Copy Alphas
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={!found.length} onClick={copyResults}>
              <CopyIcon />
              Copy Results
            </Button>
          )}
          <TaskBadge task={task} />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Close this task"
            title="Close this task"
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <TaskDatasets task={task} />
        <div className="flex flex-wrap gap-3 *:min-w-44 *:flex-1">
          <Metric
            boxed
            label="Simulated"
            value={`${fmt.int(task.simulated)} / ${fmt.int(task.target)}`}
            hint={[
              task.cached > 0 && `${fmt.int(task.cached)} from cache, no quota spent`,
              task.fullRuns > 0 &&
                `plus ${fmt.int(task.fullRuns)} Quick ${task.fullRuns === 1 ? 'Alpha' : 'Alphas'} run again in full`,
            ]
              .filter(Boolean)
              .join(' · ')}
          />
          {!done && (
            <Metric
              boxed
              label="Running"
              value={fmt.int(task.running)}
              hint={`${fmt.int(task.queued)} queued`}
            />
          )}
          <Metric
            boxed
            tone="profit"
            label="Submittable"
            value={
              <>
                {pending > 0 && '~'}
                {fmt.int(green)}
              </>
            }
          />
          <Metric
            boxed
            tone={red > 0 ? 'loss' : 'neutral'}
            label="Unsubmittable"
            value={fmt.int(red)}
            hint={found.length >= TOP_LIMIT ? `Of the best ${fmt.int(TOP_LIMIT)}` : ''}
          />
          {errors > 0 && (
            <Metric
              boxed
              tone="loss"
              label="Error"
              value={fmt.int(errors)}
              hint={task.failed > 0 ? `${fmt.int(task.failed)} returned no Alpha` : ''}
            />
          )}
          <Elapsed task={task} done={done} />
        </div>
        {task.message && (
          <Notice tone={task.status === 'FAILED' ? 'error' : 'info'} title={task.message} />
        )}
        {task.failures.length > 0 && (
          <Notice
            tone="error"
            title={`${fmt.int(task.failed)} simulation${task.failed === 1 ? '' : 's'} returned no Alpha`}
          >
            <ul className="flex flex-col gap-1">
              {task.failures.map((f) => (
                <li key={f.reason}>
                  <span className="num">{fmt.int(f.count)}×</span> {f.reason}
                </li>
              ))}
            </ul>
          </Notice>
        )}
        {task.template && (
          <Disclosure summary="Template">
            <code className="num text-body-compact break-all text-ink">{task.template}</code>
          </Disclosure>
        )}
        {top.isError && top.data && (
          <ErrorNotice error={top.error} title="Could not load the best Alphas" />
        )}
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="secondary"
            render={<Link to="/tasks/$taskId" params={{ taskId: String(task.id) }} />}
          >
            <ExternalLinkIcon />
            Open Full Results
          </Button>
        </div>
        <AlphaTable
          {...(task.lab === SETTINGS_SAMPLER
            ? { view: 'task-sampler', label: 'Results', defaults: samplerDefaults(task) }
            : { view: 'task', label: 'Top Alphas', defaults: TOP_DEFAULTS })}
          rows={rows}
          offer={task.objectiveLabel === 'Sharpe' ? TASK_OFFER : ['value', ...TASK_OFFER]}
          overrides={[objective(task)]}
          onRowClick={(r, _event, shown) => r.alphaId && onOpenAlpha(r.alphaId, alphaIds(shown))}
          openAlpha={openAlpha}
          rowClass={() => verdict}
          loading={top.isPending}
          error={top.error}
          empty={
            task.failed > 0
              ? 'No Alphas back yet: every simulation so far returned none, for the reasons above.'
              : 'No Alphas back yet.'
          }
        />
        {task.lab === SETTINGS_SAMPLER && (
          <p className="num grid w-fit grid-cols-[auto_auto] gap-x-2 gap-y-0.5 text-body-compact text-ink-subtle">
            <span className="text-pnl-positive-text">GREEN</span>
            <span>= PASS or WARNING or PENDING</span>
            <span className="text-pnl-negative-text">RED</span>
            <span>= FAIL or ERROR</span>
          </p>
        )}
      </div>
    </Panel>
  )
}

function TaskDatasets({ task }: { task: LabTask }) {
  const { region, delay, universe, datasetIds } = task
  const scope =
    region && delay !== null && universe && datasetIds.length > 0
      ? { instrumentType: 'EQUITY', region, delay, universe }
      : null
  const { tree, nameOf, ready } = useDatasetTree(scope)
  if (datasetIds.length === 0) return null
  return <DatasetChips tree={tree} value={datasetIds} nameOf={nameOf} ready={ready} />
}

function Elapsed({ task, done }: { task: LabTask; done: boolean }) {
  const waiting = task.status === 'QUEUED'
  const active = waiting || task.status === 'RUNNING'
  const now = useNow(active ? 1000 : 0)
  const from = waiting ? (task.queuedAt ?? task.createdAt) : (task.startedAt ?? task.createdAt)
  const began = Date.parse(from ?? '')
  const ended = active ? now : Date.parse(task.finishedAt ?? '')
  const elapsed = Number.isNaN(ended - began) ? null : Math.max(0, (ended - began) / 1000)
  return (
    <Metric
      boxed
      label={waiting ? 'Waiting' : 'Time Elapsed'}
      value={elapsed == null ? DASH : fmt.duration(elapsed)}
      hint={
        done
          ? ''
          : waiting
            ? 'for cores to free up'
            : task.status === 'PAUSED'
              ? 'paused'
              : task.status === 'IDLE'
                ? 'not started'
                : 'still running'
      }
    />
  )
}

function RenameTask({ task, onClose }: { task: LabTask; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [name, setName] = useState(task.name ?? '')
  const rename = useMutation({
    meta: { inline: true },
    mutationFn: () => labTasks.rename(task.id, name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['lab-tasks'] })
      void queryClient.invalidateQueries({ queryKey: ['submittable-alphas'] })
      onClose()
    },
  })

  return (
    <Dialog
      open
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title="Rename Task"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="rename-task" loading={rename.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id="rename-task"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          rename.mutate()
        }}
      >
        <Field label="Name" hint="Leave it blank to go back to the lab's own name.">
          <Input
            autoFocus
            maxLength={128}
            placeholder={[task.labName, task.templateName].filter(Boolean).join(' · ')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        {rename.isError && <ErrorNotice error={rename.error} title="Could not rename the task" />}
      </form>
    </Dialog>
  )
}

function EditTask({ task, slots, onClose }: { task: LabTask; slots: number; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [cores, setCores] = useState(task.cores)
  const [simulations, setSimulations] = useState(String(task.target))
  const count = Number(simulations)
  const least = Math.max(1, task.simulated)
  const valid = Number.isInteger(count) && count >= least && count <= MAX_SIMULATIONS
  const change = useMutation({
    meta: { inline: true },
    mutationFn: () => labTasks.change(task.id, { cores, simulations: count }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['lab-tasks'] })
      onClose()
    },
  })

  return (
    <Dialog
      open
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title="Edit Task"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!valid}
            loading={change.isPending}
            onClick={() => change.mutate()}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Fieldset legend="Cores">
          <Segmented
            label="Cores"
            items={Array.from(
              { length: task.lab === 'super-alpha' ? SUPER_ALPHA_SLOTS : slots },
              (_, i) => ({ value: i + 1, label: i + 1 }),
            )}
            value={cores}
            onChange={setCores}
          />
        </Fieldset>
        <Field
          label="Simulations"
          hint={
            task.simulated > 0 && (
              <>
                <span className="num">{fmt.int(task.simulated)}</span> simulated so far: the least
                it can be set to
              </>
            )
          }
        >
          <Input
            type="number"
            min={least}
            max={MAX_SIMULATIONS}
            step={1}
            className="w-40"
            value={simulations}
            onChange={(e) => setSimulations(e.target.value)}
          />
        </Field>
        {change.isError && <ErrorNotice error={change.error} title="Could not change the task" />}
      </div>
    </Dialog>
  )
}
