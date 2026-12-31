import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import { Empty, ErrorNotice, LINK, Panel, Skeleton } from '@/ui/kit'
import { Tooltip } from '@/ui/overlay'
import { type CategoryAlphas, distribution, type RegionAlphas } from './consultant'
import { type Box, squarify } from './treemap'

const HEIGHT = 340
const GAP = 3
const HEADER = 22
const CELL = 'absolute overflow-hidden rounded-xs bg-count-fill'

interface Group {
  key: string
  label: string
  alphas: number
  categories: CategoryAlphas[]
  open: () => void
}

const at = ({ x, y, width, height }: Box, gap: number) => ({
  left: x,
  top: y,
  width: Math.max(1, width - gap),
  height: Math.max(1, height - gap),
})

const count = (n: number) => `${fmt.int(n)} ${n === 1 ? 'Alpha' : 'Alphas'}`

/** An Alpha has one delay, so a category's counts add up across a region's delays. */
function acrossDelays(region: RegionAlphas): CategoryAlphas[] {
  const merged = new Map<string, CategoryAlphas>()
  for (const category of region.delays.flatMap((d) => d.categories)) {
    const alphas = (merged.get(category.id)?.alphas ?? 0) + category.alphas
    merged.set(category.id, { ...category, alphas })
  }
  return [...merged.values()].sort((a, b) => b.alphas - a.alphas)
}

export function DistributionPanel() {
  const query = useQuery(distribution)
  const [path, setPath] = useState<{ region: string; delay: number | null } | null>(null)
  const data = query.data
  const region = data?.regions.find((r) => r.region === path?.region)
  const delay =
    region?.delays.length === 1
      ? region.delays[0]
      : region?.delays.find((d) => d.delay === path?.delay)

  const crumbs: { label: string; open: () => void }[] = [
    { label: 'All regions', open: () => setPath(null) },
  ]
  if (region) {
    crumbs.push({
      label:
        delay && region.delays.length === 1 ? `${region.region} D${delay.delay}` : region.region,
      open: () => setPath({ region: region.region, delay: null }),
    })
    if (delay && region.delays.length > 1) crumbs.push({ label: `D${delay.delay}`, open: () => {} })
  }

  const groups: Group[] = region
    ? region.delays.map((d) => ({
        key: `${region.region}-${d.delay}`,
        label: `D${d.delay}`,
        alphas: d.alphas,
        categories: d.categories,
        open: () => setPath({ region: region.region, delay: d.delay }),
      }))
    : (data?.regions ?? []).map((r) => ({
        key: r.region,
        label: r.region,
        alphas: r.alphas,
        categories: acrossDelays(r),
        open: () => setPath({ region: r.region, delay: null }),
      }))
  const shown = delay?.alphas ?? region?.alphas ?? data?.count

  return (
    <Panel
      title="Distribution of Active Alphas"
      description="By region, delay and data category. An Alpha counts once in every category it uses. Click a tile to drill down."
      bodyClassName="flex flex-col gap-3"
    >
      {query.isPending ? (
        <Skeleton className="h-85" label="Loading the distribution" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} title="The distribution could not load" />
      ) : !data?.regions.length ? (
        <Empty title="No active Alphas yet" />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-body-compact text-ink-subtle">
            <nav aria-label="Distribution level" className="flex items-center gap-1.5">
              {crumbs.map((crumb, i) => (
                <span key={crumb.label} className="flex items-center gap-1.5">
                  {i > 0 && <span aria-hidden>/</span>}
                  {i < crumbs.length - 1 ? (
                    <button type="button" className={LINK} onClick={crumb.open}>
                      {crumb.label}
                    </button>
                  ) : (
                    <span aria-current="true" className="text-ink">
                      {crumb.label}
                    </span>
                  )}
                </span>
              ))}
            </nav>
            <span>
              <span className="num text-ink">{fmt.int(shown)}</span> active
            </span>
          </div>
          <Canvas>
            {(box) =>
              delay ? (
                <Categories categories={delay.categories} of={delay.alphas} box={box} />
              ) : (
                <Groups groups={groups} of={shown ?? 0} box={box} />
              )
            }
          </Canvas>
        </>
      )}
    </Panel>
  )
}

function Canvas({ children }: { children: (box: Box) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!ref.current) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0))
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={ref} className="relative overflow-hidden" style={{ height: HEIGHT }}>
      {width > 0 && children({ x: 0, y: 0, width, height: HEIGHT })}
    </div>
  )
}

function Groups({ groups, of, box }: { groups: Group[]; of: number; box: Box }) {
  return squarify(groups, (g) => g.alphas, box).map(({ item: group, ...tile }) => {
    const inner = {
      x: 0,
      y: HEADER,
      width: tile.width - GAP,
      height: tile.height - GAP - HEADER,
    }
    return (
      <Tooltip
        key={group.key}
        content={
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">
              {group.label} · {count(group.alphas)} ({fmt.pct(group.alphas / of, 0)})
            </span>
            {group.categories.map((c) => (
              <span key={c.id} className="flex justify-between gap-4 text-ink-muted">
                {c.name} <span className="num text-caption">{fmt.int(c.alphas)}</span>
              </span>
            ))}
          </div>
        }
      >
        <button
          type="button"
          aria-label={`${group.label}, ${count(group.alphas)}. Drill down`}
          onClick={group.open}
          className="group absolute cursor-pointer overflow-hidden rounded-xs bg-surface-2 text-left -outline-offset-2 transition-colors hover:bg-surface-4"
          style={at(tile, GAP)}
        >
          <span
            className="absolute inset-x-1.5 top-0 flex items-center gap-1.5 whitespace-nowrap text-body-compact font-medium text-ink"
            style={{ height: HEADER }}
          >
            {group.label}
            <span className="num text-caption text-ink-muted">{fmt.int(group.alphas)}</span>
          </span>
          {squarify(group.categories, (c) => c.alphas, inner).map(({ item, ...cell }) => (
            <span key={item.id} className={cn(CELL, 'text-caption text-ink')} style={at(cell, 1)}>
              {cell.width > 56 && cell.height > 20 && (
                <span className="block truncate px-1.5 py-1">{item.name}</span>
              )}
            </span>
          ))}
        </button>
      </Tooltip>
    )
  })
}

function Categories({
  categories,
  of,
  box,
}: {
  categories: CategoryAlphas[]
  of: number
  box: Box
}) {
  return squarify(categories, (c) => c.alphas, box).map(({ item, ...tile }) => {
    const text = `${item.name}: ${count(item.alphas)}, ${fmt.pct(item.alphas / of, 0)} of ${fmt.int(of)}`
    return (
      <Tooltip key={item.id} content={text}>
        <div role="img" aria-label={text} className={CELL} style={at(tile, GAP)}>
          {tile.width > 40 && tile.height > 24 && (
            <div className="flex flex-col gap-0.5 px-2 py-1.5">
              <span className="truncate text-body-compact text-ink">{item.name}</span>
              {tile.height > 44 && <span className="num text-ink">{fmt.int(item.alphas)}</span>}
            </div>
          )}
        </div>
      </Tooltip>
    )
  })
}
