import { useNavigate } from '@tanstack/react-router'
import type { Scope } from '@/api/types'
import { useScope } from '@/lib/scope'
import { Page, PageHeader } from '@/ui/kit'
import { RegionAgnosticHero, SyncHero } from './sync-matrix'

export function SyncScreen() {
  const navigate = useNavigate()
  const [scope, update] = useScope('data')
  const open = (change: Partial<Scope>) => {
    update(change)
    void navigate({ to: '/data' })
  }
  return (
    <Page>
      <PageHeader title="Sync" description="Download Data Fields from BRAIN" />
      <SyncHero scope={scope} onPick={open} />
      <RegionAgnosticHero scope={scope} onPick={open} />
    </Page>
  )
}
