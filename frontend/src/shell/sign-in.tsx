import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCcwIcon, ShieldCheckIcon } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { auth } from '@/api/core'
import { ApiError, errorMessage } from '@/api/http'
import { Button, ErrorNotice, Field, Input, Notice, Spinner } from '@/ui/kit'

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
  detail,
}: {
  storedEmail: string | null
  detail: string | null
}) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center p-6">
      <div className="flex w-full max-w-120 flex-col gap-8">
        <div className="flex items-center gap-3 self-center">
          <img src="/mark.svg" alt="" className="size-10" />
          <span className="text-headline font-semibold text-ink">Alpha Harness</span>
        </div>

        <SignInForm
          storedEmail={storedEmail}
          className="panel-highlight flex flex-col gap-5 rounded-lg border border-hairline bg-surface-1 p-10"
        >
          <div className="mb-2 flex flex-col gap-2 text-center">
            <h1 className="text-headline">Sign in to BRAIN</h1>
            <p className="text-title text-ink-subtle">Use your WorldQuant BRAIN account.</p>
          </div>
          {detail && (
            <Notice tone="warn" title="Signed out">
              {detail}
            </Notice>
          )}
        </SignInForm>
      </div>
    </div>
  )
}

export function SignInForm({
  storedEmail,
  onSignedIn,
  autoStart,
  className,
  children,
}: {
  storedEmail: string | null
  onSignedIn?: () => void
  autoStart?: boolean
  className?: string
  children?: ReactNode
}) {
  const queryClient = useQueryClient()
  const id = useId()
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
      if (!session.authenticated) {
        throw new ApiError(401, {
          code: session.verificationUrl ? 'verification_required' : 'not_authenticated',
          message: session.detail || 'That email and password were not accepted.',
          ...(session.verificationUrl ? { verificationUrl: session.verificationUrl } : {}),
          ...(session.inquiry ? { inquiry: session.inquiry } : {}),
        })
      }
      return session
    },
    onSuccess: () => {
      setPassword('')
      void queryClient.invalidateQueries()
      onSignedIn?.()
    },
  })

  const start = signIn.mutate
  const started = useRef(false)
  useEffect(() => {
    if (!autoStart || !storedEmail || started.current) return
    started.current = true
    start()
  }, [autoStart, storedEmail, start])

  const failed = signIn.error instanceof ApiError ? signIn.error : null
  const verificationUrl =
    typeof failed?.body.verificationUrl === 'string' ? failed.body.verificationUrl : null
  const inquiry = typeof failed?.body['inquiry'] === 'string' ? failed.body['inquiry'] : null
  const missing = signIn.error instanceof FieldError ? signIn.error : null
  const saved = Boolean(autoStart && storedEmail) && !(signIn.isError && !verificationUrl)

  const done = () => {
    setPassword('')
    signIn.reset()
    void queryClient.invalidateQueries()
    onSignedIn?.()
  }

  return (
    <form
      autoComplete="off"
      className={className}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        signIn.mutate()
      }}
    >
      {children}

      {saved ? (
        !(verificationUrl && inquiry) && (
          <p className="flex items-center gap-2 text-body text-ink-subtle">
            <Spinner />
            Signing in as {storedEmail} with the saved password…
          </p>
        )
      ) : (
        <>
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
              disabled={signIn.isPending}
              aria-invalid={missing?.field === 'email'}
              className={INPUT}
              onChange={(event) => {
                signIn.reset()
                setEmail(event.target.value)
              }}
            />
          </Field>
          <Field
            label={<span id={`${id}-password-name`}>Password</span>}
            className={FIELD}
            error={missing?.field === 'password' && missing.message}
          >
            <div className="relative">
              <Input
                id={`${id}-password`}
                aria-labelledby={`${id}-password-name`}
                type={shown ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder={
                  storedEmail ? 'Leave blank to use the saved password' : 'Your BRAIN password'
                }
                value={password}
                disabled={signIn.isPending}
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
                aria-controls={`${id}-password`}
                disabled={signIn.isPending}
                onClick={() => setShown((s) => !s)}
                className="absolute inset-y-0 right-3 my-auto h-8 rounded-sm px-2 text-body text-ink-subtle transition-colors hover:bg-surface-2 hover:text-ink disabled:text-ink-disabled"
              >
                {shown ? 'Hide' : 'Show'}
              </button>
            </div>
          </Field>
        </>
      )}

      {verificationUrl && inquiry ? (
        <Verification
          url={verificationUrl}
          inquiry={inquiry}
          onVerified={done}
          autoOpen={autoStart}
        />
      ) : (
        signIn.isError && !missing && <ErrorNotice error={signIn.error} title="Sign-in failed" />
      )}

      {!saved && (
        <Button
          type="submit"
          variant="primary"
          loading={signIn.isPending}
          className="mt-1 h-11 text-title"
        >
          {signIn.isPending ? 'Signing in…' : 'Sign in'}
        </Button>
      )}
    </form>
  )
}

export function Verification({
  url,
  inquiry,
  onVerified,
  autoOpen,
}: {
  url: string | null
  inquiry: string | null
  onVerified: () => void
  autoOpen?: boolean | undefined
}) {
  const [check, setCheck] = useState(url && inquiry ? { url, inquiry } : null)
  const [waiting, setWaiting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const popup = useRef<Window | null>(null)

  useEffect(() => {
    setCheck((held) =>
      url && inquiry ? (held?.inquiry === inquiry ? held : { url, inquiry }) : null,
    )
  }, [url, inquiry])

  const pending = check?.inquiry
  useEffect(() => {
    if (!waiting || !pending) return
    let stopped = false
    const stop = () => {
      stopped = true
      clearInterval(timer)
    }
    const timer = setInterval(async () => {
      try {
        const session = await auth.verify(pending)
        if (stopped) return
        if (session.authenticated) {
          stop()
          popup.current?.close()
          onVerified()
        } else if (session.verificationExpired) {
          stop()
          setWaiting(false)
          setCheck(null)
        }
      } catch (error) {
        stop()
        setWaiting(false)
        setProblem(error instanceof ApiError ? error.message : 'The check could not be read.')
      }
    }, VERIFY_EVERY_MS)
    return stop
  }, [waiting, pending, onVerified])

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

  const open = (quiet = false) => {
    if (!check) return
    setProblem(null)
    setWaiting(true)
    popup.current = window.open(check.url, 'brain-identity-check', 'width=520,height=760')
    if (!popup.current) {
      setWaiting(false)
      if (!quiet)
        setProblem(
          'Your browser blocked the window. Allow pop-ups for this page, or open the check in a new tab.',
        )
    }
  }

  const opened = useRef(false)
  useEffect(() => {
    if (!autoOpen || opened.current || !check) return
    opened.current = true
    open(true)
  })

  if (!check) {
    return (
      <Notice tone="warn" title="BRAIN's identity check expired">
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
          <Button variant="primary" onClick={() => open()} loading={waiting}>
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
