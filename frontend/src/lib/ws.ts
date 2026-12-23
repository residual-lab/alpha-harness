import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'

export type Topic = 'simulations' | 'tasks' | 'sync' | 'studies' | 'session'

type Handler = (payload: unknown) => void

const RECONNECT_MIN = 500
const RECONNECT_MAX = 10_000
const SILENCE_MS = 60_000
const PING_MS = 30_000

class Telemetry {
  private socket: WebSocket | null = null
  private handlers = new Map<string, Set<Handler>>()
  private statusHandlers = new Set<(connected: boolean) => void>()
  private delay = RECONNECT_MIN
  private connected = false
  private silence: ReturnType<typeof setTimeout> | null = null
  private lastHeard = 0

  connect(): void {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${protocol}//${location.host}/ws`)
    this.socket = socket

    socket.onopen = () => {
      this.delay = RECONNECT_MIN
      this.setConnected(true)
      this.heard()
    }
    socket.onmessage = (event) => {
      this.heard()
      let envelope: { topic?: string; payload?: unknown }
      try {
        envelope = JSON.parse(event.data)
      } catch {
        return
      }
      if (!envelope.topic || envelope.topic === 'ping') return
      for (const handler of this.handlers.get(envelope.topic) ?? []) handler(envelope.payload)
    }
    socket.onclose = () => {
      if (this.silence) clearTimeout(this.silence)
      this.silence = null
      this.setConnected(false)
      this.socket = null
      setTimeout(() => this.connect(), this.delay)
      this.delay = Math.min(this.delay * 2, RECONNECT_MAX)
    }
    socket.onerror = () => socket.close()
  }

  wake(): void {
    this.delay = RECONNECT_MIN
    if (!this.socket) this.connect()
    else if (this.socket.readyState === WebSocket.OPEN && Date.now() - this.lastHeard > PING_MS)
      this.socket.close()
  }

  private heard(): void {
    this.lastHeard = Date.now()
    if (this.silence) clearTimeout(this.silence)
    this.silence = setTimeout(() => {
      this.silence = null
      this.socket?.close()
    }, SILENCE_MS)
  }

  private setConnected(connected: boolean): void {
    this.connected = connected
    for (const handler of this.statusHandlers) handler(connected)
  }

  subscribe(topic: Topic, handler: Handler): () => void {
    const set = this.handlers.get(topic) ?? new Set()
    set.add(handler)
    this.handlers.set(topic, set)
    return () => set.delete(handler)
  }

  onStatus(handler: (connected: boolean) => void): () => void {
    this.statusHandlers.add(handler)
    handler(this.connected)
    return () => this.statusHandlers.delete(handler)
  }
}

export const telemetry = new Telemetry()

window.addEventListener('online', () => telemetry.wake())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') telemetry.wake()
})

export function useRefetchOn(
  topic: Topic,
  queryKey: readonly unknown[],
  minGapMs = 1000,
  { exact = false }: { exact?: boolean } = {},
): void {
  const queryClient = useQueryClient()
  const last = useRef(0)
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef({ queryKey, minGapMs, exact })
  useEffect(() => {
    latest.current = { queryKey, minGapMs, exact }
  })

  useEffect(() => {
    const unsubscribe = telemetry.subscribe(topic, () => {
      const fire = () => {
        const { queryKey: key, exact: only, minGapMs } = latest.current
        if (only && queryClient.isFetching({ queryKey: key, exact: true })) {
          pending.current = setTimeout(fire, minGapMs)
          return
        }
        last.current = Date.now()
        pending.current = null
        void queryClient.invalidateQueries({ queryKey: key, exact: only })
      }
      if (pending.current) return
      const gap = latest.current.minGapMs
      const since = Date.now() - last.current
      if (since >= gap) fire()
      else pending.current = setTimeout(fire, gap - since)
    })
    return () => {
      unsubscribe()
      if (pending.current) clearTimeout(pending.current)
      pending.current = null
    }
  }, [topic, queryClient])
}
