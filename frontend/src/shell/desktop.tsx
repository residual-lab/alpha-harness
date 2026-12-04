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

export const inDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
export const onMac = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
export const MOD = onMac ? '⌘' : 'Ctrl+'

if (inDesktop) {
  const external = (url: string | URL | undefined) => /^https:\/\//.test(String(url ?? ''))
  const browse = (url: string) =>
    void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(url))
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
      <button
        type="button"
        aria-label="Close to the tray"
        className={cn(CONTROL, 'hover:bg-pnl-negative hover:text-white')}
        onClick={() => void appWindow.close()}
      >
        <Glyph>
          <path d="M0 0l10 10M10 0L0 10" shapeRendering="geometricPrecision" />
        </Glyph>
      </button>
    </div>
  )
}

const ENDED: Record<string, string> = { COMPLETE: 'finished', PAUSED: 'paused', FAILED: 'failed' }
const LIVE = new Set(['QUEUED', 'RUNNING'])

export async function notify(title: string, body: string) {
  if (document.visibilityState === 'visible' && document.hasFocus()) return
  if (!inDesktop) {
    if ('Notification' in window && Notification.permission === 'granted')
      new Notification(title, { body })
    return
  }
  const { isPermissionGranted, sendNotification } = await import('@tauri-apps/plugin-notification')
  if (!(await isPermissionGranted())) return
  sendNotification({ title, body })
}

export function DesktopNotifications() {
  const tasks = useQuery({ queryKey: ['lab-tasks'], queryFn: labTasks.list })
  useRefetchOn('studies', ['lab-tasks'], 2_000, { exact: true })
  const update = useUpdateStatus()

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
    const ended = list.filter(
      (task) => ENDED[task.status] && (!before.has(task.id) || LIVE.has(before.get(task.id) ?? '')),
    )
    const name = (task: (typeof list)[number]) => task.name || task.templateName || task.labName
    const [only] = ended
    if (ended.length === 1 && only) {
      void notify(`${name(only)} ${ENDED[only.status]}`, only.message || only.labName)
    } else if (ended.length > 1) {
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
