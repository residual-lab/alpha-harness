import {
  createRootRoute,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  lazyRouteComponent,
  redirect,
} from '@tanstack/react-router'
import { MOD } from '@/shell/desktop'
import { Shell } from '@/shell/shell'
import { Button, Empty, ErrorNotice, Page, Panel } from '@/ui/kit'

const root = createRootRoute({ component: Shell })

const index = createRoute({
  getParentRoute: () => root,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/dashboard' })
  },
})

const dashboard = createRoute({
  getParentRoute: () => root,
  path: '/dashboard',
  component: lazyRouteComponent(() => import('@/screens/dashboard'), 'DashboardScreen'),
})

const matrix = createRoute({
  getParentRoute: () => root,
  path: '/matrix',
  component: lazyRouteComponent(() => import('@/screens/matrix'), 'MatrixScreen'),
})

const data = createRoute({
  getParentRoute: () => root,
  path: '/data',
  component: lazyRouteComponent(() => import('@/screens/data'), 'DataScreen'),
})

const labs = createRoute({ getParentRoute: () => root, path: '/labs' })
const labsIndex = createRoute({
  getParentRoute: () => labs,
  path: '/',
  component: lazyRouteComponent(() => import('@/screens/research-labs'), 'ResearchLabsScreen'),
})
const searchLab = createRoute({
  getParentRoute: () => labs,
  path: 'search',
  component: lazyRouteComponent(() => import('@/screens/research-labs/search'), 'SearchLabScreen'),
})
const templateLab = createRoute({
  getParentRoute: () => labs,
  path: 'template',
  component: lazyRouteComponent(
    () => import('@/screens/research-labs/template'),
    'TemplateLabScreen',
  ),
})
const evolutionLab = createRoute({
  getParentRoute: () => labs,
  path: 'evolution',
  component: lazyRouteComponent(
    () => import('@/screens/research-labs/evolution'),
    'EvolutionLabScreen',
  ),
})
const powerPoolLab = createRoute({
  getParentRoute: () => labs,
  path: 'power-pool',
  component: lazyRouteComponent(
    () => import('@/screens/research-labs/power-pool'),
    'PowerPoolLabScreen',
  ),
})
const remixLab = createRoute({
  getParentRoute: () => labs,
  path: 'remix',
  validateSearch: (search: Record<string, unknown>): { alpha?: string } =>
    typeof search['alpha'] === 'string' ? { alpha: search['alpha'] } : {},
  component: lazyRouteComponent(() => import('@/screens/research-labs/remix'), 'RemixLabScreen'),
})
const superAlphaLab = createRoute({
  getParentRoute: () => labs,
  path: 'super-alpha',
  component: lazyRouteComponent(
    () => import('@/screens/research-labs/super-alpha'),
    'SuperAlphaLabScreen',
  ),
})
const tools = createRoute({ getParentRoute: () => root, path: '/tools' })
const toolsIndex = createRoute({
  getParentRoute: () => tools,
  path: '/',
  component: lazyRouteComponent(() => import('@/screens/tools'), 'ToolsScreen'),
})
const settingsSampler = createRoute({
  getParentRoute: () => tools,
  path: 'settings-sampler',
  validateSearch: (search: Record<string, unknown>) => ({
    alpha: typeof search['alpha'] === 'string' ? search['alpha'] : undefined,
    ...(search['sweep'] === 'decay' ? { sweep: 'decay' as const } : {}),
  }),
  component: lazyRouteComponent(
    () => import('@/screens/tools/settings-sampler'),
    'SettingsSamplerScreen',
  ),
})

const correlationBreaker = createRoute({
  getParentRoute: () => tools,
  path: 'correlation-breaker',
  validateSearch: (search: Record<string, unknown>) => ({
    alpha: typeof search['alpha'] === 'string' ? search['alpha'] : undefined,
  }),
  component: lazyRouteComponent(
    () => import('@/screens/tools/correlation-breaker'),
    'CorrelationBreakerScreen',
  ),
})

const fieldsSampler = createRoute({
  getParentRoute: () => tools,
  path: 'fields-sampler',
  validateSearch: (search: Record<string, unknown>) => ({
    alpha: typeof search['alpha'] === 'string' ? search['alpha'] : undefined,
  }),
  component: lazyRouteComponent(
    () => import('@/screens/tools/fields-sampler'),
    'FieldsSamplerScreen',
  ),
})

const pasteAlphas = createRoute({
  getParentRoute: () => tools,
  path: 'paste-alphas',
  component: lazyRouteComponent(() => import('@/screens/tools/paste-alphas'), 'PasteAlphasScreen'),
})

const tasks = createRoute({ getParentRoute: () => root, path: '/tasks' })
const tasksIndex = createRoute({
  getParentRoute: () => tasks,
  path: '/',
  validateSearch: (search: Record<string, unknown>): { view?: 'submittable'; task?: number } => ({
    ...(search['view'] === 'submittable' ? { view: 'submittable' as const } : {}),
    ...(typeof search['task'] === 'number' ? { task: search['task'] } : {}),
  }),
  component: lazyRouteComponent(() => import('@/screens/tasks'), 'TasksScreen'),
})
const taskResults = createRoute({
  getParentRoute: () => tasks,
  path: '$taskId',
  component: lazyRouteComponent(() => import('@/screens/tasks/results'), 'TaskResultsScreen'),
})

const pool = createRoute({ getParentRoute: () => root, path: '/pool' })
const poolIndex = createRoute({
  getParentRoute: () => pool,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/pool/$tab', params: { tab: 'stored' } })
  },
})
const poolTab = createRoute({
  getParentRoute: () => pool,
  path: '$tab',
  component: lazyRouteComponent(() => import('@/screens/pool'), 'PoolScreen'),
})

const portfolio = createRoute({
  getParentRoute: () => root,
  path: '/portfolio',
  component: lazyRouteComponent(() => import('@/screens/portfolio'), 'PortfolioScreen'),
})

const alpha = createRoute({
  getParentRoute: () => root,
  path: '/alpha/$alphaId',
  component: lazyRouteComponent(() => import('@/screens/alpha'), 'AlphaScreen'),
})

const ai = createRoute({
  getParentRoute: () => root,
  path: '/ai',
  component: lazyRouteComponent(() => import('@/screens/ai'), 'AiScreen'),
})
const aiIndex = createRoute({
  getParentRoute: () => ai,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/ai/$tab', params: { tab: 'providers' } })
  },
})
const aiTab = createRoute({ getParentRoute: () => ai, path: '$tab' })
const aiThread = createRoute({ getParentRoute: () => ai, path: 'assistant/$threadId' })

const leaderboard = createRoute({ getParentRoute: () => root, path: '/leaderboard' })
const leaderboardIndex = createRoute({
  getParentRoute: () => leaderboard,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/leaderboard/$tab', params: { tab: 'consultant' } })
  },
})
const leaderboardTab = createRoute({
  getParentRoute: () => leaderboard,
  path: '$tab',
  validateSearch: (search: Record<string, unknown>): { board?: string } =>
    typeof search['board'] === 'string' ? { board: search['board'] } : {},
  component: lazyRouteComponent(() => import('@/screens/leaderboard'), 'LeaderboardScreen'),
})

const competitionsRoute = createRoute({
  getParentRoute: () => root,
  path: '/competitions',
  component: lazyRouteComponent(() => import('@/screens/competitions'), 'CompetitionsScreen'),
})

const spcRoute = createRoute({
  getParentRoute: () => root,
  path: '/spc',
  component: lazyRouteComponent(() => import('@/screens/spc'), 'SpcScreen'),
})

const sync = createRoute({
  getParentRoute: () => root,
  path: '/sync',
  component: lazyRouteComponent(() => import('@/screens/sync'), 'SyncScreen'),
})

const pyramids = createRoute({
  getParentRoute: () => root,
  path: '/pyramids',
  component: lazyRouteComponent(() => import('@/screens/pyramids'), 'PyramidsScreen'),
})

const routeTree = root.addChildren([
  index,
  dashboard,
  matrix,
  data,
  labs.addChildren([
    labsIndex,
    searchLab,
    templateLab,
    evolutionLab,
    powerPoolLab,
    remixLab,
    superAlphaLab,
  ]),
  tools.addChildren([toolsIndex, settingsSampler, correlationBreaker, fieldsSampler, pasteAlphas]),
  leaderboard.addChildren([leaderboardIndex, leaderboardTab]),
  competitionsRoute,
  spcRoute,
  tasks.addChildren([tasksIndex, taskResults]),
  pool.addChildren([poolIndex, poolTab]),
  portfolio,
  alpha,
  ai.addChildren([aiIndex, aiTab, aiThread]),
  pyramids,
  sync,
])

function RouteError({ error, reset }: ErrorComponentProps) {
  return (
    <Page>
      <ErrorNotice error={error} title="This screen failed to render" />
      <Button onClick={reset}>Try again</Button>
    </Page>
  )
}

function NotFound() {
  return (
    <Page>
      <Panel>
        <Empty title="There is no screen here">
          Use the sidebar, or press {MOD}K to go to a screen or lab.
        </Empty>
      </Panel>
    </Page>
  )
}

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: NotFound,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
