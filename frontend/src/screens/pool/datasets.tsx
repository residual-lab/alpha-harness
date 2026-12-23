import { useQuery } from '@tanstack/react-query'
import { ArrowLeftIcon, RefreshCwIcon } from 'lucide-react'
import { useState } from 'react'
import { DASH, fmt } from '@/lib/format'
import { sortRows } from '@/screens/data/state'
import { Button, ErrorNotice, Input, Notice, Panel, Skeleton } from '@/ui/kit'
import { type Column, DataTable, Pager, type Sort } from '@/ui/table'
import { type DatasetAlpha, type DatasetUse, pool } from './api'
import { CopyDatasetId } from './dataset-sources'

const DATASETS: Column<DatasetUse>[] = [
  {
    key: 'name',
    header: 'Dataset',
    width: 'minmax(180px,2fr)',
    sortable: true,
    cell: (r) => r.name ?? DASH,
  },
  {
    key: 'datasetId',
    header: 'Dataset ID',
    width: 'minmax(144px,1fr)',
    sortable: true,
    cell: (r) => (
      <div className="flex min-w-0 items-center gap-1">
        <span className="num truncate text-link" title={r.datasetId}>
          {r.datasetId}
        </span>
        <CopyDatasetId id={r.datasetId} />
      </div>
    ),
  },
  {
    key: 'fields',
    header: 'Data Fields',
    width: '106px',
    sortable: true,
    align: 'right',
    cell: (r) => fmt.int(r.fields),
  },
  {
    key: 'alphas',
    header: 'Alphas',
    width: '96px',
    sortable: true,
    align: 'right',
    cell: (r) => fmt.int(r.alphas),
  },
  {
    key: 'submitted',
    header: 'Submitted',
    width: '112px',
    sortable: true,
    align: 'right',
    cell: (r) => fmt.int(r.submitted),
  },
  {
    key: 'lastUsed',
    header: 'Last Used',
    width: '140px',
    sortable: true,
    cell: (r) => fmt.date(r.lastUsed),
  },
]
const ALPHAS: Column<DatasetAlpha>[] = [
  {
    key: 'alphaId',
    header: 'Alpha ID',
    width: '135px',
    cell: (r) => <span className="num text-link">{r.alphaId}</span>,
  },
  {
    key: 'fields',
    header: 'Data Fields',
    width: 'minmax(200px,2fr)',
    cell: (r) => r.fields.join(', '),
  },
  {
    key: 'market',
    header: 'Market',
    width: 'minmax(180px,1fr)',
    cell: (r) => `${r.region ?? DASH} · D${r.delay ?? DASH} · ${r.universe ?? DASH}`,
  },
  {
    key: 'submitted',
    header: 'Status',
    width: '120px',
    cell: (r) => (r.submitted ? 'Submitted' : 'Unsubmitted'),
  },
  { key: 'dateCreated', header: 'Created', width: '145px', cell: (r) => fmt.date(r.dateCreated) },
]

type OpenAlpha = (id: string, ids: string[]) => void

export function DatasetsUsed({ onOpen }: { onOpen: OpenAlpha }) {
  const [term, setTerm] = useState('')
  const [sort, setSort] = useState<Sort>({ key: 'alphas', desc: true })
  const [id, setId] = useState<string | null>(null)
  const usage = useQuery({
    queryKey: ['pool', 'datasets'],
    queryFn: pool.datasets,
    refetchOnMount: 'always',
    refetchInterval: (q) => (q.state.data?.remaining && !q.state.error ? 150 : false),
  })
  const data = usage.data
  if (usage.isError) return <ErrorNotice error={usage.error} title="Could not read dataset usage" />
  if (!data || data.remaining)
    return (
      <Panel title="Reading stored Alpha expressions">
        <div role="status" className="flex flex-col gap-2 text-body-compact text-ink-muted">
          {data
            ? `${fmt.int(data.remaining)} expressions remaining. You can leave and continue later.`
            : 'Checking your local Alpha history…'}
          <Skeleton className="h-20" />
        </div>
      </Panel>
    )
  const selected = data.datasets.find((d) => d.datasetId === id)
  if (selected) return <DatasetAlphas dataset={selected} back={() => setId(null)} onOpen={onOpen} />
  const query = term.trim().toLowerCase()
  const rows = sortRows(
    data.datasets.filter(
      (d) => d.datasetId.toLowerCase().includes(query) || d.name?.toLowerCase().includes(query),
    ),
    sort,
  )
  return (
    <Panel
      title="Datasets Used"
      description="Each stored regular Alpha or regional child counts once per dataset. Select a dataset to see its Alphas and Data Fields."
      actions={
        <Button size="sm" loading={usage.isFetching} onClick={() => void usage.refetch()}>
          <RefreshCwIcon />
          Refresh
        </Button>
      }
      bodyClassName="flex flex-col gap-3"
    >
      {data.unmatched > 0 && (
        <Notice tone="warn" title="Some sources could not be identified">
          {fmt.int(data.unmatched)} {data.unmatched === 1 ? 'Alpha has' : 'Alphas have'} unreadable
          expressions, no Data Fields or fields without a unique match. Sync the relevant markets to
          fill in missing dataset details.
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Input
          className="max-w-sm"
          aria-label="Search datasets by name or ID"
          placeholder="Search datasets by name or ID"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
        />
        <span className="num text-body-compact text-ink-subtle">
          {fmt.int(rows.length)} of {fmt.int(data.datasets.length)} datasets
        </span>
      </div>
      <DataTable
        label="Datasets Used"
        rows={rows}
        columns={DATASETS}
        rowKey={(r) => r.datasetId}
        rowHeight={36}
        onRowClick={(r) => setId(r.datasetId)}
        sort={sort}
        onSort={setSort}
        page={rows.length}
        empty={
          query
            ? 'No dataset matches this search.'
            : 'No datasets identified yet. Sync your Alphas and the Data Fields for their markets.'
        }
      />
    </Panel>
  )
}

const LIMIT = 100
function DatasetAlphas({
  dataset,
  back,
  onOpen,
}: {
  dataset: DatasetUse
  back: () => void
  onOpen: OpenAlpha
}) {
  const [offset, setOffset] = useState(0)
  const page = useQuery({
    queryKey: ['pool', 'datasets', dataset.datasetId, offset],
    queryFn: () => pool.datasetAlphas(dataset.datasetId, offset, LIMIT),
  })
  return (
    <Panel
      title={dataset.name ?? dataset.datasetId}
      actions={
        <Button size="sm" onClick={back}>
          <ArrowLeftIcon />
          All datasets
        </Button>
      }
      bodyClassName="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center gap-2 text-body-compact text-ink-muted">
        <span className="num">{dataset.datasetId}</span>
        <CopyDatasetId id={dataset.datasetId} />
        <span>
          {fmt.int(dataset.alphas)} Alphas · {fmt.int(dataset.submitted)} submitted
        </span>
      </div>
      <DataTable
        label="Alphas using this dataset"
        rows={page.data ?? []}
        columns={ALPHAS}
        rowKey={(r) => r.alphaId}
        loading={page.isPending}
        error={page.error}
        page={offset}
        onRowClick={(r, _, shown) =>
          onOpen(
            r.alphaId,
            shown.map((a) => a.alphaId),
          )
        }
      />
      <Pager limit={LIMIT} offset={offset} total={dataset.alphas} onChange={setOffset} />
    </Panel>
  )
}
