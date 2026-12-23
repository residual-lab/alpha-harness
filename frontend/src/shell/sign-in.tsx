import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCcwIcon, ShieldCheckIcon } from 'lucide-react'
import { type FormEvent, useEffect, useEffectEvent, useRef, useState } from 'react'
import { auth } from '@/api/core'
import { ApiError, errorMessage } from '@/api/http'
import type { EngineStatus } from '@/api/types'
import { Button, ErrorNotice, Field, Input, Notice } from '@/ui/kit'

const VERIFY_EVERY_MS = 2_500

const FIELD = '[&>span:first-child]:text-body'
const INPUT = 'h-11 px-4 text-title'

class FieldError extends Error {
  field: 'email' | 'password'
  constructor(field: 'email' | 'password', message: string) {
    super(message)
    this.field = field
  }
}

export function SignIn({
  storedEmail,
  connection,
}: {
  storedEmail: string | null
  connection: EngineStatus['connection']
}) {
  const queryClient = useQueryClient()
  const [email, setEmail] = useState(storedEmail ?? '')
  const [password, setPassword] = useState('')
  const [shown, setShown] = useState(false)

  const signIn = useMutation({
    meta: { inline: true },
    mutationFn: async () => {
      const trimmed = email.trim()
      const reuseStored = !password && storedEmail && (!trimmed || trimmed === storedEmail)
      if (!trimmed && !storedEmail) throw new FieldError('email', 'Enter your BRAIN account email.')
      if (!password && !reuseStored) throw new FieldError('password', 'Enter your password.')
      const session = reuseStored ? await auth.login() : await auth.login(trimmed, password)
      if (!session.authenticated && !(session.verificationUrl && session.inquiry)) {
        throw new ApiError(401, {
          code: 'not_authenticated',
          message: session.detail || 'That email and password were not accepted.',
        })
      }
      return session
    },
    onSuccess: () => {
      setPassword('')
      void queryClient.invalidateQueries()
    },
  })

  const expired = connection.state === 'VERIFYING_EXPIRED'
  const current = connection.state === 'CONNECTED' ? signIn.data : connection
  const verificationUrl = current?.verificationUrl ?? null
  const inquiry = current?.inquiry ?? null
  const verifying = Boolean(verificationUrl && inquiry) || expired
  const locked = (verifying && !expired) || signIn.isPending
  const missing = signIn.error instanceof FieldError ? signIn.error : null

  const done = () => {
    setPassword('')
    signIn.reset()
    void queryClient.invalidateQueries()
  }

  return (
    <div className="flex min-h-svh flex-col items-center justify-center p-6">
      <div className="flex w-full max-w-120 flex-col gap-8">
        <div className="flex items-center gap-3 self-center">
          <img src="/mark.svg" alt="" className="size-10" />
          <span className="text-headline font-semibold text-ink">Alpha Harness</span>
        </div>

        <form
          autoComplete="off"
          className="panel-highlight flex flex-col gap-5 rounded-lg border border-hairline bg-surface-1 p-10"
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            if (!locked) signIn.mutate()
          }}
        >
          <div className="mb-2 flex flex-col gap-2 text-center">
            <h1 className="text-headline">Sign in to BRAIN</h1>
            <p className="text-title text-ink-subtle">Use your WorldQuant BRAIN account.</p>
          </div>

          <Field
            label="Email"
            className={FIELD}
            error={missing?.field === 'email' && missing.message}
          >
            <Input
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              required={!storedEmail}
              value={email}
              disabled={locked}
              aria-invalid={missing?.field === 'email'}
              className={INPUT}
              onChange={(event) => {
                signIn.reset()
                setEmail(event.target.value)
              }}
            />
          </Field>
          <Field
            label={<span id="brain-password-name">Password</span>}
            className={FIELD}
            error={missing?.field === 'password' && missing.message}
          >
            <div className="relative">
              <Input
                id="brain-password"
                aria-labelledby="brain-password-name"
                type={shown ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder={
                  storedEmail ? 'Leave blank to use the saved password' : 'Your BRAIN password'
                }
                value={password}
                disabled={locked}
                aria-invalid={missing?.field === 'password'}
                className={`${INPUT} pr-18`}
                onChange={(event) => {
                  signIn.reset()
                  setPassword(event.target.value)
                }}
              />
              <button
                type="button"
                aria-pressed={shown}
                aria-controls="brain-password"
                disabled={locked}
                onClick={() => setShown((s) => !s)}
                className="absolute inset-y-0 right-3 my-auto h-8 rounded-sm px-2 text-body text-ink-subtle transition-colors hover:bg-surface-2 hover:text-ink disabled:text-ink-disabled"
              >
                {shown ? 'Hide' : 'Show'}
              </button>
            </div>
          </Field>

          {verifying && (
            <Verification
              url={verificationUrl}
              inquiry={inquiry}
              onVerified={done}
              onExpired={signIn.reset}
            />
          )}
          {signIn.isError && !missing && (
            <ErrorNotice error={signIn.error} title="Sign-in failed" />
          )}

          <Button
            type="submit"
            disabled={locked}
            variant="primary"
            loading={signIn.isPending}
            className="mt-1 h-11 text-title"
          >
            {signIn.isPending ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </div>
    </div>
  )
}

export function Verification({
  url,
  inquiry,
  onVerified,
  onExpired,
}: {
  url: string | null
  inquiry: string | null
  onVerified: () => void
  onExpired?: () => void
}) {
  const [check, setCheck] = useState(url && inquiry ? { url, inquiry } : null)
  const [waiting, setWaiting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const popup = useRef<Window | null>(null)

  useEffect(() => {
    setWaiting(false)
    setProblem(null)
    setCheck((held) =>
      url && inquiry ? (held?.inquiry === inquiry ? held : { url, inquiry }) : null,
    )
  }, [url, inquiry])

  const verified = useEffectEvent(onVerified)
  const lapsed = useEffectEvent(() => onExpired?.())
  const pending = check?.inquiry
  useEffect(() => {
    if (!waiting || !pending) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const session = await auth.verify(pending)
        if (stopped) return
        if (session.authenticated) {
          popup.current?.close()
          verified()
          return
        }
        if (session.verificationExpired) {
          setWaiting(false)
          setCheck(null)
          lapsed()
          return
        }
        if (session.inquiry && session.inquiry !== pending && session.verificationUrl) {
          setWaiting(false)
          setCheck({ inquiry: session.inquiry, url: session.verificationUrl })
          return
        }
        timer = setTimeout(poll, VERIFY_EVERY_MS)
      } catch (error) {
        if (stopped) return
        setWaiting(false)
        setProblem(error instanceof ApiError ? error.message : 'The check could not be read.')
      }
    }
    timer = setTimeout(poll, VERIFY_EVERY_MS)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [waiting, pending])

  const newCheck = useMutation({
    mutationFn: auth.newCheck,
    onSuccess: (session) => {
      if (session.authenticated) onVerified()
      else if (session.verificationUrl && session.inquiry)
        setCheck({ url: session.verificationUrl, inquiry: session.inquiry })
      else setProblem(session.detail || 'BRAIN did not start a new check. Sign in again.')
    },
    onError: (error) => setProblem(errorMessage(error)),
  })

  const open = () => {
    if (!check) return
    setProblem(null)
    setWaiting(true)
    popup.current = window.open(check.url, 'brain-identity-check', 'width=520,height=760')
    if (!popup.current) {
      setWaiting(false)
      setProblem(
        'Your browser blocked the window. Allow pop-ups for this page, or open the check in a new tab.',
      )
    }
  }

  if (!check) {
    return (
      <Notice tone="warn" title="BRAIN needs a new identity check">
        <div className="flex flex-col gap-3">
          <p>
            It closed before it was finished. A new one opens the same way, with no password to
            type. Queued work waits until BRAIN accepts it.
          </p>
          {problem && <p className="text-status-warning">{problem}</p>}
          <div>
            <Button
              variant="primary"
              loading={newCheck.isPending}
              onClick={() => {
                setProblem(null)
                newCheck.mutate()
              }}
            >
              <RotateCcwIcon />
              Start a new check
            </Button>
          </div>
        </div>
      </Notice>
    )
  }

  return (
    <Notice tone="warn" title="BRAIN needs to verify your identity">
      <div className="flex flex-col gap-3">
        <p>
          {waiting
            ? 'Finish the check in the window that opened. Alpha Harness carries on as soon as BRAIN accepts it — leave this page open.'
            : 'The check opens in its own window; you will not need to type your password again. Queued work waits until BRAIN accepts it.'}
        </p>
        {problem && <p className="text-status-warning">{problem}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={open} loading={waiting}>
            <ShieldCheckIcon />
            {waiting ? 'Waiting for BRAIN…' : 'Verify identity'}
          </Button>
          {waiting && (
            <button
              type="button"
              className="text-body text-ink-subtle underline-offset-2 hover:underline"
              onClick={() => setWaiting(false)}
            >
              Stop waiting
            </button>
          )}
        </div>
      </div>
    </Notice>
  )
}
