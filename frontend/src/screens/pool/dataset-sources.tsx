import { CopyIcon } from 'lucide-react'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/ui/kit'
import type { DatasetSource } from './api'

export function CopyDatasetId({ id }: { id: string }) {
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      title="Copy Dataset ID"
      aria-label={`Copy Dataset ID ${id}`}
      onClick={(event) => {
        event.stopPropagation()
        void copyText(
          async () => id,
          (text) => text,
        )
          .then(() => toast.success(`Copied ${id}`))
          .catch(() => toast.error('Could not copy the Dataset ID.'))
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <CopyIcon />
    </Button>
  )
}

export function DatasetSources({ sources }: { sources: DatasetSource[] }) {
  if (!sources.length) return null
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-caption font-medium text-ink-muted">Datasets Used</h3>
      <ul className="divide-y divide-hairline rounded-md border border-hairline">
        {sources.map((source) => (
          <li key={source.datasetId ?? ''} className="px-3 py-2 text-body-compact">
            {source.datasetId ? (
              <div className="flex flex-wrap items-center gap-x-2">
                {source.name && source.name !== source.datasetId && (
                  <span className="text-ink">{source.name}</span>
                )}
                <code className="num text-ink">{source.datasetId}</code>
                <CopyDatasetId id={source.datasetId} />
              </div>
            ) : (
              <p className="text-status-warning">
                No unique match in this market. Sync its Data Fields to check again.
              </p>
            )}
            <p className="num break-all text-ink-subtle">{source.fields.join(', ')}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}
