import { Link, useParams } from '@tanstack/react-router'
import { POOL_TABS } from '@/shell/nav'
import { Empty, LINK, Page, PageHeader, Panel, TabBar, TabLink } from '@/ui/kit'
import { DatasetsUsed } from './datasets'
import { useDetailSheet } from './detail'
import { Stored } from './stored'
import { Submittable } from './submittable'
import { AlphaCounts, SyncAlphasButton } from './vault'

export function PoolScreen() {
  const { tab } = useParams({ from: '/pool/$tab' })
  const detail = useDetailSheet()

  const body =
    tab === 'stored' ? (
      <Stored onOpen={detail.open} openId={detail.openId} />
    ) : tab === 'submittable' ? (
      <Submittable onOpen={detail.open} />
    ) : tab === 'datasets' ? (
      <DatasetsUsed onOpen={detail.open} />
    ) : (
      <Panel>
        <Empty title={`No tab called “${tab}”`}>
          <Link to="/pool/$tab" params={{ tab: POOL_TABS[0].tab }} className={LINK}>
            Go to {POOL_TABS[0].label}
          </Link>
        </Empty>
      </Panel>
    )

  return (
    <Page>
      <PageHeader title="Alphas" actions={<SyncAlphasButton />} />
      <AlphaCounts />
      <TabBar>
        {POOL_TABS.map((t) => (
          <TabLink key={t.tab} to="/pool/$tab" params={{ tab: t.tab }}>
            {t.label}
          </TabLink>
        ))}
      </TabBar>
      {body}
      {detail.sheet}
    </Page>
  )
}
