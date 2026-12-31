import { useMutation, useQueryClient } from '@tanstack/react-query'
import { SendIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { IGNORED_CHECKS, PROD_CORRELATION_CHECK, QUOTA_CHECKS } from '@/api/platform'
import { fmt, isNum } from '@/lib/format'
import { Button, ErrorNotice, KV, Notice } from '@/ui/kit'
import { Confirm } from '@/ui/overlay'
import { type AlphaInfo, alpha as api } from './api'

const NOT_GATING = new Set<string>(
  [...QUOTA_CHECKS, ...IGNORED_CHECKS].filter((name) => name !== PROD_CORRELATION_CHECK),
)

export function SubmitAlpha({ alpha: a }: { alpha: AlphaInfo }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const submit = useMutation({
    meta: { inline: true },
    mutationFn: () => api.submit(a.alphaId),
    onSuccess: (result) => {
      if (!result.submitted) return
      const regions = result.submittedRegions
      toast.success(
        `Submitted ${a.alphaId} to BRAIN${regions.length ? `: ${regions.join(', ')}` : ''}`,
      )
      setOpen(false)
    },
    // After an error too: BRAIN may have taken it, and its page is what says so.
    onSettled: () => {
      for (const queryKey of [['alpha'], ['pool'], ['quarter'], ['consultant'], ['today']])
        void queryClient.invalidateQueries({ queryKey })
      void queryClient.invalidateQueries({ queryKey: ['submittable-alphas'] })
    },
  })

  const regionAgnostic = a.type === 'RA_PARENT'
  const settings = a.settings as Record<string, string | number | undefined>
  const { sharpe, fitness } = (a.periods.is ?? {}) as Record<string, unknown>
  const unresolved = (a.periods.is?.checks ?? []).filter(
    (c) => (c.result === 'PENDING' || c.result === 'WARNING') && !NOT_GATING.has(c.name),
  )
  const refused = submit.data && !submit.data.submitted ? submit.data : null

  return (
    <>
      <Button
        size="sm"
        variant="primary"
        onClick={() => {
          submit.reset()
          setOpen(true)
        }}
      >
        <SendIcon aria-hidden />
        Submit
      </Button>
      <Confirm
        open={open}
        onOpenChange={(next) => !submit.isPending && setOpen(next)}
        title={regionAgnostic ? 'Submit this region-agnostic Alpha?' : 'Submit this Alpha?'}
        confirmLabel={submit.isPending ? 'Submitting' : 'Submit permanently'}
        danger
        pending={submit.isPending}
        onConfirm={() => submit.mutate()}
      >
        <div className="flex flex-col gap-3">
          <KV
            items={[
              ['Alpha', a.name ? `${a.alphaId} · ${a.name}` : a.alphaId],
              ['Market', `${settings['region']} D${settings['delay']} · ${settings['universe']}`],
              ...(isNum(sharpe)
                ? ([
                    ['Sharpe / Fitness', `${fmt.ratio(sharpe)} / ${fmt.ratio(fitness as number)}`],
                  ] as [string, string][])
                : []),
            ]}
          />
          <p>
            {regionAgnostic
              ? 'This submits the parent once, using one of your daily submissions. BRAIN takes in every regional child that passes, and needs at least two.'
              : 'This uses one of your daily submissions.'}{' '}
            It cannot be undone.
          </p>
          {unresolved.length > 0 && !refused && !submit.isError && (
            <Notice tone="warn">
              Not computed yet: {unresolved.map((c) => c.name).join(', ')}. Run Check Submission
              first to see them.
            </Notice>
          )}
          {refused && (
            <Notice tone="error" title="Not submitted">
              {refused.failedChecks.length > 0
                ? `BRAIN refused it: ${refused.failedChecks.map((c) => String(c['name'])).join(', ')}.`
                : 'BRAIN did not take it in and gave no reason. Run Check Submission to see its checks.'}
            </Notice>
          )}
          {submit.isError && (
            <>
              <ErrorNotice error={submit.error} title="BRAIN did not confirm the submission" />
              <p>It may still have gone in. Check its status on this page before trying again.</p>
            </>
          )}
        </div>
      </Confirm>
    </>
  )
}
