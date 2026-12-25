import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { simulations } from '@/api/core'
import type { EngineStatus } from '@/api/types'
import { inDesktop, notify } from './desktop'

export interface Pause {
  key: 'identity' | 'offline' | 'session' | 'limit' | 'busy' | 'service'
  chip: string
  title: string
  body: string
}

const QUEUED = 'Queued work stays queued.'

export function pausesOf(status: EngineStatus | undefined): Pause[] {
  if (!status) return []
  const pauses: Pause[] = []
  const state = status.connection.state
  if (state === 'VERIFYING') {
    pauses.push({
      key: 'identity',
      chip: 'Identity check',
      title: 'BRAIN needs to verify your identity',
      body: `Sending is paused until BRAIN accepts the check. ${QUEUED}`,
    })
  } else if (state === 'VERIFYING_EXPIRED') {
    pauses.push({
      key: 'identity',
      chip: 'Identity check',
      title: "BRAIN's identity check expired",
      body: `It closed before it was finished: start a new check to resume sending. ${QUEUED}`,
    })
  } else if (state === 'OFFLINE') {
    pauses.push({
      key: 'offline',
      chip: 'Offline',
      title: 'BRAIN cannot be reached',
      body: `This computer has no connection to BRAIN. Sending and reading results resume by themselves once it is back. ${QUEUED}`,
    })
  } else if (state === 'SIGNED_OUT' || status.sessionLost) {
    pauses.push({
      key: 'session',
      chip: 'Session lost',
      title: 'BRAIN is not accepting your session',
      body: `Sending is paused. It resumes by itself once the session is renewed, or as soon as you sign in again. ${QUEUED}`,
    })
  }
  if (status.dailyLimitHit) {
    pauses.push({
      key: 'limit',
      chip: 'Daily limit',
      title: "BRAIN's daily simulation limit is reached",
      body: `Nothing more will be sent until the allowance resets at midnight US Eastern. ${QUEUED}`,
    })
  }
  if (status.serviceRetryAt) {
    const retry = new Date(status.serviceRetryAt).toLocaleTimeString()
    pauses.push({
      key: 'service',
      chip: 'BRAIN unavailable',
      title: 'BRAIN reported repeated simulation failures',
      body: `Sending resumes automatically at ${retry}. Results already in progress are still checked. ${QUEUED}`,
    })
  }
  if (status.busyElsewhere) {
    pauses.push({
      key: 'busy',
      chip: 'Busy elsewhere',
      title: 'BRAIN is busy with simulations started elsewhere',
      body: 'BRAIN is already running simulations you started elsewhere (website or notebook). Alpha Harness waits for free slots.',
    })
  }
  return pauses
}

export function PauseAlerts() {
  const engine = useQuery({ queryKey: ['simulations', 'engine'], queryFn: simulations.engine })
  const pauses = pausesOf(engine.data)

  const seen = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (!engine.data) return
    const now = pausesOf(engine.data)
    const before = seen.current
    seen.current = new Set(now.map((pause) => pause.title))
    if (before)
      for (const pause of now) if (!before.has(pause.title)) void notify(pause.title, pause.body)
  }, [engine.data])

  const paused = pauses.length > 0
  useEffect(() => {
    document.title = paused ? 'Paused · Alpha Harness' : 'Alpha Harness'
  }, [paused])

  useEffect(() => {
    if (inDesktop || !('Notification' in window) || Notification.permission !== 'default') return
    const ask = () => void Notification.requestPermission()
    window.addEventListener('pointerdown', ask, { once: true })
    return () => window.removeEventListener('pointerdown', ask)
  }, [])

  return null
}
