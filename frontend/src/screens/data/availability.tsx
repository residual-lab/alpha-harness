import { useQuery } from '@tanstack/react-query'
import { GlobeIcon, LeafIcon, MapPinIcon, SunriseIcon } from 'lucide-react'
import { type ReactNode, useEffect } from 'react'
import { type CatalogFacets, catalog } from '@/api/catalog'
import { REGION_AGNOSTIC_REGION } from '@/api/platform'
import type { Scope } from '@/api/types'
import { cn } from '@/lib/cn'
import { fmt } from '@/lib/format'
import { isRegionAgnostic, regionLabel, runsRegionAgnostic } from '@/lib/scope'
import { Button } from '@/ui/kit'
import { type FieldFilterState, useFieldFilter } from './state'

type Counts = CatalogFacets['availability']

function Toggle({
  on,
  disabled,
  icon,
  label,
  count,
  title,
  onClick,
}: {
  on: boolean
  disabled?: boolean
  icon: ReactNode
  label: string
  count: number | undefined
  title: string
  onClick: () => void
}) {
  return (
    <Button
      variant={on ? 'primary' : 'secondary'}
      size="sm"
      aria-pressed={on}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {icon}
      {label}
      <span className={cn('num', on ? 'opacity-80' : 'text-ink-subtle')}>{fmt.int(count)}</span>
    </Button>
  )
}

export function AvailabilityFilters({
  scope,
  counts,
  market,
  value,
  onChange,
}: {
  scope: Scope
  counts: Counts | undefined
  market: Counts | undefined
  value?: FieldFilterState | undefined
  onChange?: ((change: Partial<FieldFilterState>) => void) | undefined
}) {
  const explorer = useFieldFilter((s) => s.filter)
  const setExplorer = useFieldFilter((s) => s.set)
  const filter = value ?? explorer
  const set = onChange ?? setExplorer
  const scopes = useQuery({ queryKey: ['catalog', 'scopes'], queryFn: catalog.scopes })

  const offersAgnostic = runsRegionAgnostic(scope)
  const offersRegion = !isRegionAgnostic(scope)
  const offersFast = scope.region === 'USA' && scope.delay === 1
  const allDownloaded = scopes.data
    ? scopes.data.some(
        (s) => s.region === REGION_AGNOSTIC_REGION && s.instrument_type === scope.instrumentType,
      )
    : true

  useEffect(() => {
    const drop: Record<string, false> = {}
    if (filter.region_agnostic && !offersAgnostic) drop['region_agnostic'] = false
    if (filter.region_exclusive && !offersRegion) drop['region_exclusive'] = false
    if (filter.fast_d1 && !offersFast) drop['fast_d1'] = false
    if (Object.keys(drop).length) set(drop)
  }, [
    filter.region_agnostic,
    filter.region_exclusive,
    filter.fast_d1,
    offersAgnostic,
    offersRegion,
    offersFast,
    set,
  ])

  const unknown = market?.utilization_known === 0
  const region = regionLabel(scope.region)
  return (
    <div role="group" aria-label="Availability" className="flex flex-wrap items-center gap-2">
      <span className="text-body-compact text-ink-subtle">Availability</span>
      <Toggle
        on={Boolean(filter.underutilized)}
        icon={<LeafIcon />}
        label="Underutilized"
        count={unknown ? undefined : counts?.underutilized}
        title="Only Data Fields that BRAIN marked as underutilized in this market"
        onClick={() => set({ underutilized: !filter.underutilized })}
      />
      {offersAgnostic && (
        <Toggle
          on={Boolean(filter.region_agnostic)}
          disabled={!allDownloaded && !filter.region_agnostic}
          icon={<GlobeIcon />}
          label="Region Agnostic"
          count={allDownloaded ? counts?.region_agnostic : undefined}
          title={
            allDownloaded
              ? 'Only Fields that also exist in the All Regions market, so a region-agnostic simulation can use them'
              : 'Download the All Regions market in BRAIN › Sync first'
          }
          onClick={() => set({ region_agnostic: !filter.region_agnostic, region_exclusive: false })}
        />
      )}
      {offersRegion && (
        <Toggle
          on={Boolean(filter.region_exclusive)}
          icon={<MapPinIcon />}
          label={`${region} Exclusive`}
          count={counts?.region_exclusive}
          title={`Only Fields found in ${region} and in no other downloaded region, All Regions included`}
          onClick={() =>
            set({ region_exclusive: !filter.region_exclusive, region_agnostic: false })
          }
        />
      )}
      {offersFast && (
        <Toggle
          on={Boolean(filter.fast_d1)}
          icon={<SunriseIcon />}
          label="Fast D1"
          count={counts?.fast_d1}
          title="Only Fast D1 Fields: a regular Delay 1 Field's data as of today's open, named …_fast_d1. BRAIN takes a Fast D1 Alpha only if it beats the same Alpha on the regular Fields."
          onClick={() => set({ fast_d1: !filter.fast_d1 })}
        />
      )}
      {unknown ? (
        <p className="basis-full text-body-compact text-ink-subtle">
          This market has no utilization data. Refresh Data Fields in BRAIN › Sync to check for
          tags.
        </p>
      ) : (
        filter.underutilized && (
          <p className="basis-full text-body-compact text-ink-subtle">
            Only fields tagged by BRAIN are selected. For quota-free simulations, every other field
            in the Alpha must also be tagged or be a permitted PV1 support field.
          </p>
        )
      )}
    </div>
  )
}
