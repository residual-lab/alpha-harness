import {
  ChartPieIcon,
  ClipboardListIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  Grid3x3Icon,
  LayersIcon,
  LayoutGridIcon,
  ListChecksIcon,
  MedalIcon,
  RefreshCwIcon,
  SparklesIcon,
  TriangleIcon,
  TrophyIcon,
  WrenchIcon,
} from 'lucide-react'

export const POOL_TABS = [
  { tab: 'stored', label: 'Stored' },
  { tab: 'submittable', label: 'Submittable' },
  { tab: 'datasets', label: 'Datasets Used' },
] as const

export const AI_TABS = [
  { tab: 'providers', label: 'Providers' },
  { tab: 'keys', label: 'Keys' },
  { tab: 'models', label: 'Models' },
  { tab: 'budget', label: 'Budget' },
  { tab: 'prompts', label: 'Prompts' },
  { tab: 'assistant', label: 'Assistant' },
] as const

export const LEADERBOARD_TABS = [
  { tab: 'consultant', label: 'Consultant' },
  { tab: 'genius', label: 'Genius' },
  { tab: 'spc', label: 'SPC' },
  { tab: 'competitions', label: 'Competitions' },
] as const

export const LAB_TABS = [
  { tab: 'search', label: 'Search Lab', to: '/labs/search' },
  { tab: 'template', label: 'Template Lab', to: '/labs/template' },
  { tab: 'evolution', label: 'Evolution Lab', to: '/labs/evolution' },
  { tab: 'power-pool', label: 'LLM Power Pool Lab', to: '/labs/power-pool' },
  { tab: 'remix', label: 'LLM Remix Lab', to: '/labs/remix' },
  { tab: 'super-alpha', label: 'Super Alpha Lab', to: '/labs/super-alpha' },
] as const

export const TOOL_TABS = [
  { tab: 'settings-sampler', label: 'Settings Sampler', to: '/tools/settings-sampler' },
  { tab: 'correlation-breaker', label: 'Correlation Breaker', to: '/tools/correlation-breaker' },
  { tab: 'fields-sampler', label: 'Fields Sampler', to: '/tools/fields-sampler' },
  { tab: 'paste-alphas', label: 'Paste Alphas', to: '/tools/paste-alphas' },
] as const

export const NAV = [
  {
    to: '/dashboard',
    group: '',
    label: 'Dashboard',
    icon: LayoutGridIcon,
  },
  {
    to: '/matrix',
    group: '',
    label: 'Simulation Matrix',
    icon: Grid3x3Icon,
  },
  {
    to: '/data',
    group: 'Research',
    label: 'Data Explorer',
    icon: DatabaseIcon,
  },
  {
    to: '/labs',
    group: 'Research',
    label: 'Research Labs',
    icon: FlaskConicalIcon,
    tabs: LAB_TABS,
  },
  {
    to: '/tools',
    group: 'Research',
    label: 'Tools',
    icon: WrenchIcon,
    tabs: TOOL_TABS,
  },
  {
    to: '/tasks',
    group: 'Results',
    label: 'Tasks',
    icon: ListChecksIcon,
  },
  {
    to: '/pool',
    group: 'Results',
    label: 'Alphas',
    icon: LayersIcon,
    tabs: POOL_TABS,
  },
  {
    to: '/portfolio',
    group: 'Results',
    label: 'Portfolio',
    icon: ChartPieIcon,
  },
  {
    to: '/leaderboard',
    group: 'BRAIN',
    label: 'Leaderboard',
    icon: MedalIcon,
    tabs: LEADERBOARD_TABS,
  },
  {
    to: '/competitions',
    group: 'BRAIN',
    label: 'Competitions',
    icon: TrophyIcon,
  },
  {
    to: '/spc',
    group: 'BRAIN',
    label: 'SPC Prompts',
    icon: ClipboardListIcon,
  },
  {
    to: '/pyramids',
    group: 'BRAIN',
    label: 'Pyramids',
    icon: TriangleIcon,
  },
  {
    to: '/sync',
    group: 'BRAIN',
    label: 'Sync',
    icon: RefreshCwIcon,
  },
  {
    to: '/ai',
    group: 'Setup',
    label: 'LLM Integration',
    icon: SparklesIcon,
    tabs: AI_TABS,
  },
] as const
