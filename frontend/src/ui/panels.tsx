import { Children, type ReactNode, useSyncExternalStore } from 'react'
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels'
import { cn } from '@/lib/cn'

export const WIDE = '(min-width: 1024px)'

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', notify)
      return () => list.removeEventListener('change', notify)
    },
    () => window.matchMedia(query).matches,
  )
}

interface PaneSize {
  default?: number | string
  min?: number | string
  max?: number | string
}

export function ResizeHandle({ variant = 'gutter' }: { variant?: 'gutter' | 'edge' }) {
  const edge = variant === 'edge'
  return (
    <Separator
      className={cn(
        'group relative flex shrink-0 cursor-col-resize justify-center self-stretch outline-none',
        edge ? 'z-10 -ml-px w-px' : 'w-3',
      )}
    >
      <span
        className={cn(
          'h-full w-px transition-colors group-data-[separator=active]:w-0.5 group-data-[separator=active]:bg-primary-focus group-data-[separator=focus]:w-0.5 group-data-[separator=focus]:bg-primary-focus group-data-[separator=hover]:w-0.5 group-data-[separator=hover]:bg-hairline-strong',
          edge ? 'bg-transparent' : 'bg-hairline',
        )}
      />
      {edge && <span aria-hidden className="absolute inset-y-0 -right-1.5 -left-1.5" />}
    </Separator>
  )
}

export function SplitPane({
  id,
  first,
  children,
}: {
  id: string
  first: PaneSize
  children: ReactNode
}) {
  const wide = useMediaQuery(WIDE)
  const [a, b] = Children.toArray(children)
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: `ah-panels:${id}`,
    storage: localStorage,
    onlySaveAfterUserInteractions: true,
  })
  if (!wide)
    return (
      <div className="flex min-w-0 flex-col gap-3">
        {a}
        {b}
      </div>
    )
  return (
    <Group
      id={id}
      orientation="horizontal"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      className="min-w-0"
    >
      <Panel
        id="first"
        defaultSize={first.default}
        minSize={first.min}
        maxSize={first.max}
        className="min-w-0"
      >
        {a}
      </Panel>
      <ResizeHandle />
      <Panel id="second" className="min-w-0">
        {b}
      </Panel>
    </Group>
  )
}
