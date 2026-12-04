import { Link, Navigate, useParams } from '@tanstack/react-router'
import { AI_TABS } from '@/shell/nav'
import {
  Empty,
  ErrorNotice,
  LINK,
  Page,
  PageHeader,
  Panel,
  Skeleton,
  TabBar,
  TabLink,
} from '@/ui/kit'
import { Assistant } from './assistant'
import { Budget } from './budget'
import { Keys } from './keys'
import { Models } from './models'
import { Prompts } from './prompts'
import { Providers } from './providers'
import { useKeys } from './shared'

const SCREENS = { keys: Keys, models: Models, budget: Budget } as const
const KEYLESS = new Set(['providers', 'prompts'])

export function AiScreen() {
  const params = useParams({ strict: false })
  const keys = useKeys()
  const threadId = params.threadId ? Number(params.threadId) || null : null
  const tab = params.threadId ? 'assistant' : params.tab
  const Screen = tab && tab in SCREENS ? SCREENS[tab as keyof typeof SCREENS] : null
  const hasKeys = (keys.data?.keys.length ?? 0) > 0
  const tabs = hasKeys ? AI_TABS : AI_TABS.filter((t) => KEYLESS.has(t.tab))

  return (
    <Page>
      {keys.isSuccess && !hasKeys && !KEYLESS.has(tab ?? '') && (
        <Navigate to="/ai/$tab" params={{ tab: 'providers' }} replace />
      )}
      <PageHeader title="LLM Integration" />
      {keys.isError && <ErrorNotice title="Could not load the Keys" error={keys.error} />}
      {keys.isSuccess && (
        <TabBar>
          {tabs.map((t) => (
            <TabLink key={t.tab} to="/ai/$tab" params={{ tab: t.tab }}>
              {t.label}
            </TabLink>
          ))}
        </TabBar>
      )}
      {keys.isPending ? (
        <Skeleton className="h-64" />
      ) : tab === 'prompts' ? (
        <Prompts />
      ) : !hasKeys || tab === 'providers' ? (
        <Providers />
      ) : tab === 'assistant' ? (
        <Assistant threadId={threadId} />
      ) : Screen ? (
        <Screen />
      ) : (
        <Panel>
          <Empty title={`There is no “${tab}” tab`}>
            <Link to="/ai/$tab" params={{ tab: 'providers' }} className={LINK}>
              Go to Providers
            </Link>
          </Empty>
        </Panel>
      )}
    </Page>
  )
}
