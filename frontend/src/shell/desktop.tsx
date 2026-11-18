/**
 * Inside the desktop app only: system notifications for what happens while the window is out of
 * sight — a task ending, an update to install (sending pausing is `PauseAlerts`, in either mode).
 * Each is raised when its state changes, never for what was already so when the window opened.
 */

import { useQuery } from '@tanstack/react-query'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { components } from '@/api/generated'
import { errorMessage, http } from '@/api/http'
import { cn } from '@/lib/cn'
import { useRefetchOn } from '@/lib/ws'
import { labTasks } from '@/screens/tasks/api'
import { useUpdateStatus } from './update'

/** Tauri puts its bridge into the page it shows; a browser tab has none. */
export const inDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
/** macOS keeps its own window buttons, drawn over the top bar's left end. */
export const onMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
/** The shortcut modifier as this keyboard writes it: most consultants are on Windows. */
export const MOD = onMac ? '⌘' : 'Ctrl+'

// Windows' own caption buttons: 46px wide, a 10px glyph drawn in hairline strokes. Icon-set
// glyphs at 16px with round caps read as app buttons, not as the window's.
/**
 * A web page belongs in the default browser, as it does when the app runs in one: the window
 * shows the app alone, and a link it opened in a popup of its own had no browser behind it.
 * BRAIN is the exception. Its identity check opens in a window of its own (see `main_window` in
 * `main.rs`), which sign-in watches and closes once BRAIN accepts it. Its site opens in one BRAIN
 * window (`open_brain`), already signed in with the app's session, so nobody signs in twice.
 */
if (inDesktop) {
  const external = (url: string | URL | undefined) => /^https:\/\//.test(String(url ?? ''))
  const browse = (url: string) =>
    void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url))
  /** BRAIN's site, which opens in a window of the app's own, signed in with the app's session. */
  const onBrain = (url: string) => {
    try {
      const { protocol, hostname } = new URL(url)
      return protocol === 'https:' && hostname === 'platform.worldquantbrain.com'
    } catch {
      return false
    }
  }
  const openBrain = async (url: string) => {
    try {
      const { cookies } =
        await http.post<components['schemas']['BrainWindow']>('/api/auth/brain-window')
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('open_brain', { url, cookies })
    } catch (error) {
      // Tauri answers a command it lacks, or one that failed, with a bare string.
      const why = typeof error === 'string' ? error : errorMessage(error)
      browse(url)
      toast('BRAIN opened in your browser instead', {
        description: /not (found|allowed)/i.test(why)
          ? 'Update the desktop app to open BRAIN signed in, in a window of its own.'
          : why,
      })
    }
  }
  const visit = (url: string) => (onBrain(url) ? void openBrain(url) : browse(url))
  const open = window.open.bind(window)
  window.open = (url, target, features) => {
    if (target === 'brain-identity-check' && url) {
      // Should the window still not open, the check is finished in the browser instead: BRAIN
      // is asked whether it is done either way, so sign-in completes all the same.
      const opened = open(url, target, features)
      if (opened) return opened
      browse(String(url))
      return { close: () => {} } as Window
    }
    if (!external(url)) return open(url, target, features)
    visit(String(url))
    return null
  }
  document.addEventListener(
    'click',
    (event) => {
      const link = (event.target as Element | null)?.closest?.('a[target="_blank"]')
      if (!(link instanceof HTMLAnchorElement) || !external(link.href)) return
      event.preventDefault()
      visit(link.href)
    },
    true,
  )
}

const CONTROL =
  'flex h-12 w-[46px] items-center justify-center text-ink-muted transition-colors hover:bg-surface-2 hover:text-ink'

/** A 10px caption glyph, crisp on the pixel grid at 1x. */
const Glyph = ({ children }: { children: ReactNode }) => (
  <svg
    width="10"
    height="10"
    viewBox="0 0 10 10"
    fill="none"
    stroke="currentColor"
    strokeWidth="1"
    shapeRendering="crispEdges"
    aria-hidden
  >
    {children}
  </svg>
)

/** Minimise, maximise and close, for Windows and Linux, where the window has no title bar. */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    const appWindow = getCurrentWindow()
    const read = () => void appWindow.isMaximized().then(setMaximized)
    read()
    const stop = appWindow.onResized(read)
    return () => void stop.then((unlisten) => unlisten())
  }, [])
  const appWindow = getCurrentWindow()
  return (
    <div className="flex">
      <button
        type="button"
        aria-label="Minimise"
        className={CONTROL}
        onClick={() => void appWindow.minimize()}
      >
        <Glyph>
          <path d="M0 5.5h10" />
        </Glyph>
      </button>
      <button
        type="button"
        aria-label={maximized ? 'Restore' : 'Maximise'}
        className={CONTROL}
        onClick={() => void appWindow.toggleMaximize()}
      >
        <Glyph>
          {maximized ? (
            <path d="M0.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" />
          ) : (
            <path d="M0.5 0.5h9v9h-9z" />
          )}
        </Glyph>
      </button>
      {/* Closing keeps Alpha Harness in the tray, as the window's own close did. */}
      <button
        type="button"
        aria-label="Close to the tray"
        className={cn(CONTROL, 'hover:bg-pnl-negative hover:text-white')}
        onClick={() => void appWindow.close()}
      >
        <Glyph>
          {/* Diagonals are antialiased, or they stair-step. */}
          <path d="M0 0l10 10M10 0L0 10" shapeRendering="geometricPrecision" />
        </Glyph>
      </button>
    </div>
  )
}

const ENDED: Record<string, string> = { COMPLETE: 'finished', PAUSED: 'paused', FAILED: 'failed' }
const LIVE = new Set(['QUEUED', 'RUNNING'])

export async function notify(title: string, body: string) {
  // What is on screen already says it.
  if (document.visibilityState === 'visible' && document.hasFocus()) return
  if (!inDesktop) {
    if ('Notification' in window && Notification.permission === 'granted')
      new Notification(title, { body })
    return
  }
  // Asked once, on mount: a prompt raised from the tray is held back or unwelcome.
  const { isPermissionGranted, sendNotification } = await import('@tauri-apps/plugin-notification')
  if (!(await isPermissionGranted())) return
  sendNotification({ title, body })
}

export function DesktopNotifications() {
  // The same queries the Tasks page and the header read, so this costs nothing extra on screen.
  const tasks = useQuery({ queryKey: ['lab-tasks'], queryFn: labTasks.list })
  // The list alone: a task's results nest under the same key and keep their own pace.
  useRefetchOn('studies', ['lab-tasks'], 2_000, { exact: true })
  const update = useUpdateStatus()

  // Asked now, while the window is in front: macOS may hold back a prompt raised from the tray.
  useEffect(() => {
    void import('@tauri-apps/plugin-notification').then(async (plugin) => {
      if (!(await plugin.isPermissionGranted())) await plugin.requestPermission()
    })
  }, [])

  const statuses = useRef<Map<number, string> | null>(null)
  useEffect(() => {
    const list = tasks.data?.tasks
    if (!list) return
    const before = statuses.current
    statuses.current = new Map(list.map((t) => [t.id, t.status]))
    if (!before) return
    // A task new since the last look may have started and ended between two of them.
    const ended = list.filter(
      (task) => ENDED[task.status] && (!before.has(task.id) || LIVE.has(before.get(task.id) ?? '')),
    )
    const name = (task: (typeof list)[number]) => task.name || task.templateName || task.labName
    const [only] = ended
    if (ended.length === 1 && only) {
      void notify(`${name(only)} ${ENDED[only.status]}`, only.message || only.labName)
    } else if (ended.length > 1) {
      // One notice for a batch, as when several tasks end in the same moment.
      const shown = ended.slice(0, 3).map((t) => `${name(t)} ${ENDED[t.status]}`)
      const more = ended.length > 3 ? `, and ${ended.length - 3} more` : ''
      void notify(`${ended.length} tasks ended`, `${shown.join(', ')}${more}.`)
    }
  }, [tasks.data])

  const offered = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!update.data) return
    const now = update.data.available ? update.data.latest : null
    const before = offered.current
    offered.current = now
    if (before !== undefined && now && now !== before)
      void notify(`Alpha Harness ${now} is available`, 'Open Alpha Harness to install it.')
  }, [update.data])

  return null
}
