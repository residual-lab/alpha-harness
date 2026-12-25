import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { fmt } from '@/lib/format'
import { Badge, Button, Disclosure, Empty, ErrorNotice, Panel, Skeleton } from '@/ui/kit'
import { messages } from './consultant'
import { MessageBody } from './message-body'

const FIRST = 5
const ALL = 50

export function Notifications() {
  const [limit, setLimit] = useState(FIRST)
  const list = useQuery({ ...messages(limit), placeholderData: keepPreviousData })
  const rows = list.data?.results ?? []
  const unread = rows.filter((m) => !m.read).length
  const more = limit < ALL && (list.data?.count ?? 0) > rows.length

  return (
    <Panel
      title="Notifications"
      description="Announcements from BRAIN, newest first."
      actions={unread > 0 && <Badge>{fmt.int(unread)} unread</Badge>}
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
          {more && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              loading={list.isPlaceholderData}
              onClick={() => setLimit(limit === FIRST ? 20 : ALL)}
            >
              Show more
            </Button>
          )}
        </>
      )}
    </Panel>
  )
}
