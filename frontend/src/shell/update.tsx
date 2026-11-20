import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DownloadIcon, LoaderCircleIcon, TriangleAlertIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { create } from 'zustand'
import { update } from '@/api/core'
import { errorMessage } from '@/api/http'
import { telemetry } from '@/lib/ws'
import { Button, ErrorNotice } from '@/ui/kit'
import { Dialog } from '@/ui/overlay'

const POLL_MS = 15 * 60 * 1000
const FIRST_LOOK_MS = 40_000
const RECONNECT_MS = 1500
const RECONNECT_GIVE_UP_MS = 5 * 60 * 1000

function Installing({ version }: { version: string }) {
  const [waited, setWaited] = useState(0)

  useEffect(() => {
    const started = Date.now()
    let wentAway = false
    const timer = setInterval(async () => {
      setWaited(Date.now() - started)
      try {
        const response = await fetch('/api/health', { cache: 'no-store' })
        if (!response.ok) return
        const body = (await response.json()) as { version?: string }
        if (body.version === version || wentAway) window.location.reload()
      } catch {
        wentAway = true
      }
    }, RECONNECT_MS)
    return () => clearInterval(timer)
  }, [version])

  const stuck = waited > RECONNECT_GIVE_UP_MS
  return (
    <div className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-3 bg-canvas/95 p-6 text-center">
      <p className="text-title text-ink">Installing {version}</p>
      <p className="max-w-prose text-body text-ink-subtle">
        {stuck
          ? 'This is taking longer than it should. Close this window and start Alpha Harness again — the update is applied on the way back up.'
          : 'Alpha Harness is closing, installing the new version and starting again. This page reloads itself when it is ready.'}
      </p>
    </div>
  )
}

let servedBy: string | null = null

telemetry.onStatus((connected) => {
  if (!connected) return
  fetch('/api/health', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((body: { version?: string } | null) => {
      if (!body?.version) return
      servedBy ??= body.version
      if (body.version !== servedBy) window.location.reload()
    })
    .catch(() => {})
})

const useInstalling = create<{ version: string | null; closed: boolean }>(() => ({
  version: null,
  closed: false,
}))

export function InstallingOverlay() {
  const version = useInstalling((s) => s.version)
  const closed = useInstalling((s) => s.closed)
  if (closed)
    return (
      <div className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-3 bg-canvas/95 p-6 text-center">
        <p className="text-title text-ink">Alpha Harness is closed</p>
        <p className="max-w-prose text-body text-ink-subtle">
          Queued simulations wait until you open it again, the same way you opened it this time. You
          can close this tab.
        </p>
      </div>
    )
  return version === null ? null : <Installing version={version} />
}

export function useQuitApp() {
  return useMutation({
    mutationFn: update.quit,
    onSuccess: () => useInstalling.setState({ closed: true }),
  })
}

export function useApplyUpdate() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: update.apply,
    onSuccess: (started) => {
      useInstalling.setState({ version: started.version })
      void queryClient.invalidateQueries({ queryKey: ['update'] })
    },
  })
}

export function useUpdateStatus() {
  return useQuery({
    queryKey: ['update'],
    queryFn: () => update.status(),
    staleTime: POLL_MS,
    refetchInterval: (query) => (query.state.data?.checkedAt ? POLL_MS : FIRST_LOOK_MS),
    refetchIntervalInBackground: true,
    retry: false,
  })
}

export function VersionBadge() {
  const queryClient = useQueryClient()
  const status = useUpdateStatus()
  const [rechecking, setRechecking] = useState(false)
  const current = status.data?.current
  const problem = status.data?.problem ?? (status.isError ? errorMessage(status.error) : null)

  const recheck = async () => {
    setRechecking(true)
    try {
      queryClient.setQueryData(['update'], await update.status(true))
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      setRechecking(false)
    }
  }

  return (
    <span className="flex items-center gap-1.5 text-body-compact text-ink-subtle">
      <span className="num">{status.data?.isRelease ? current : 'dev'}</span>
      {problem && (
        <button
          type="button"
          onClick={recheck}
          disabled={rechecking}
          title={`${problem}\n\nClick to check again.`}
          aria-label={`Could not check for updates: ${problem}. Check again.`}
          className="inline-flex items-center rounded-xs text-status-warning transition-colors hover:text-ink disabled:text-ink-disabled"
        >
          {rechecking ? (
            <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <TriangleAlertIcon className="size-3.5" aria-hidden />
          )}
        </button>
      )}
    </span>
  )
}

function LauncherNotice({
  version,
  file,
  url,
  collapsed,
}: {
  version: string | null
  file: string
  url: string
  collapsed: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {collapsed ? (
        <Button
          size="icon-sm"
          variant="secondary"
          className="self-center"
          aria-label={`Update ${file}`}
          title={`A newer ${file} is out`}
          onClick={() => setOpen(true)}
        >
          <TriangleAlertIcon aria-hidden />
        </Button>
      ) : (
        <Button size="sm" variant="secondary" className="w-full" onClick={() => setOpen(true)}>
          <TriangleAlertIcon aria-hidden />
          Update {file}
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={`A newer ${file} is out`}
        description={version ? `Yours is ${version}.` : 'Yours is from before they were dated.'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Not now
            </Button>
            <Button
              variant="primary"
              render={<a href={url} target="_blank" rel="noopener noreferrer" />}
            >
              Open the release
            </Button>
          </>
        }
      >
        <p className="text-body-compact text-ink-subtle">
          Alpha Harness updates itself, but it cannot replace the program that starts it. Download{' '}
          <span className="num">{file}</span> from the release, quit this one, then install and open
          the new one. Nothing you have is lost — your data, alphas and sign-in all stay. If you had
          the old <span className="num">AlphaHarness</span> program, or a shortcut you made to it,
          that can then go in the bin.
        </p>
      </Dialog>
    </>
  )
}

export function UpdateBadge({ collapsed = false }: { collapsed?: boolean }) {
  const [open, setOpen] = useState(false)
  const status = useUpdateStatus()
  const apply = useApplyUpdate()

  const data = status.data
  const notice = data?.launcherOutdated ? (
    <LauncherNotice
      version={data.launcher}
      file={data.launcherFile}
      url={data.url || data.releasesUrl}
      collapsed={collapsed}
    />
  ) : null
  if (!data?.available) return notice

  return (
    <>
      {collapsed ? (
        <Button
          size="icon-sm"
          variant="primary"
          className="self-center"
          aria-label={`Update to ${data.latest}`}
          title={`Update to ${data.latest}`}
          onClick={() => setOpen(true)}
        >
          <DownloadIcon aria-hidden />
        </Button>
      ) : (
        <Button size="sm" variant="primary" className="w-full" onClick={() => setOpen(true)}>
          <DownloadIcon aria-hidden />
          Update to {data.latest}
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={`Alpha Harness ${data.latest}`}
        description={`You are running ${data.current}.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Not now
            </Button>
            {data.canInstall ? (
              <Button
                variant="primary"
                loading={apply.isPending}
                disabled={data.pending !== null}
                onClick={() => apply.mutate()}
              >
                {data.pending ? `${data.pending} is already installing` : 'Update and restart'}
              </Button>
            ) : (
              <Button
                variant="primary"
                render={<a href={data.url} target="_blank" rel="noopener noreferrer" />}
              >
                Open the release
              </Button>
            )}
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {data.problem && (
            <ErrorNotice error={new Error(data.problem)} title="The last update did not apply" />
          )}
          {apply.isError && <ErrorNotice error={apply.error} title="The update did not start" />}
          {!data.canInstall && (
            <p className="text-body-compact text-ink-subtle">
              This copy was not started by the Alpha Harness launcher, so it cannot update itself.
              Install the new version the way you installed this one.
            </p>
          )}
          {data.notes && (
            <pre className="max-h-72 overflow-auto rounded-sm border border-hairline bg-canvas p-3 text-body-compact whitespace-pre-wrap text-ink-muted">
              {data.notes}
            </pre>
          )}
          {data.canInstall && (
            <p className="text-body-compact text-ink-subtle">
              Alpha Harness closes, installs the new version and opens again. Simulations already
              running on BRAIN keep going and are picked up on the way back.
            </p>
          )}
        </div>
      </Dialog>
      {notice}
    </>
  )
}
