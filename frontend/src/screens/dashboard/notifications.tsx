import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { fmt } from '@/lib/format'
import { Badge, Disclosure, Empty, ErrorNotice, Panel, Segmented, Skeleton } from '@/ui/kit'
import { Pager } from '@/ui/table'
import { type MessageKind, messages } from './consultant'
import { MessageBody } from './message-body'

const PAGE = 5
const KINDS: { value: MessageKind; label: string }[] = [
  { value: 'NOTIFICATION', label: 'For you' },
  { value: 'ANNOUNCEMENT', label: 'Announcements' },
]

export function Notifications() {
  const [kind, setKind] = useState<MessageKind>('NOTIFICATION')
  const [offset, setOffset] = useState(0)
  const list = useQuery({
    ...messages(kind, PAGE, offset),
    placeholderData: keepPreviousData,
  })
  const rows = list.data?.results ?? []

  return (
    <Panel
      title="Notifications"
      actions={
        <Segmented
          label="Messages shown"
          value={kind}
          onChange={(next) => {
            setKind(next)
            setOffset(0)
          }}
          items={KINDS}
        />
      }
      bodyClassName="flex flex-col gap-2"
    >
      {list.isPending ? (
        <Skeleton className="h-48" label="Loading notifications" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} title="Notifications could not load" />
      ) : rows.length === 0 ? (
        <Empty title="No notifications" />
      ) : (
        <>
          {rows.map((m) => (
            <Disclosure
              key={m.id}
              summary={
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 flex-1 break-words text-ink">{m.title}</span>
                  {!m.read && <Badge>New</Badge>}
                  <time
                    dateTime={m.dateCreated}
                    title={fmt.dateTime(m.dateCreated)}
                    className="shrink-0 text-body-compact text-ink-subtle"
                  >
                    {fmt.ago(m.dateCreated)}
                  </time>
                </span>
              }
            >
              {m.description ? (
                <MessageBody html={m.description} />
              ) : (
                <p className="text-body text-ink-subtle">This one has no text.</p>
              )}
            </Disclosure>
          ))}
          <Pager total={list.data.count} offset={offset} limit={PAGE} onChange={setOffset} />
        </>
      )}
    </Panel>
  )
}
