import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { today } from '@/api/core'
import { useCores } from '@/lib/preferences'
import { useScopeOptions } from '@/lib/scope'
import { AddTaskButtons, useAddTask } from '@/screens/research-labs/add-task'
import {
  labBody,
  MAX_SIMULATIONS,
  simulationsValid,
  useLabMarket,
  useLabPreview,
  vectorOperatorsOf,
} from '@/screens/research-labs/lab-task'
import {
  type SearchLabOptions,
  type SearchLabRequest,
  searchLab,
} from '@/screens/research-labs/search/api'
import { useSearchLab } from '@/screens/research-labs/search/state'
import { DatasetsPanel, MarketPanel, SettingsPanel } from '@/screens/research-labs/task-settings'
import {
  Button,
  Checkbox,
  Chips,
  Disclosure,
  ErrorNotice,
  Fieldset,
  LINK,
  Page,
  PageHeader,
} from '@/ui/kit'

export function SearchLabScreen() {
  const stored = useSearchLab()
  const set = useSearchLab.setState
  const day = useQuery({ queryKey: ['today'], queryFn: () => today.get() })
  const { chosen, scope, choose, move } = useLabMarket(stored, set, '/labs/search')

  const options = useQuery({
    queryKey: ['search-lab', 'options'],
    queryFn: searchLab.options,
    staleTime: 5 * 60_000,
  })
  const maxSimulations = options.data?.maxSimulations ?? MAX_SIMULATIONS
  const unspoken = day.data?.simulations.unspoken ?? 0
  const suggested = unspoken > 0 ? Math.min(unspoken, maxSimulations) : null
  const draft = { ...stored, simulations: stored.simulations ?? suggested }
  const vectorOperators = vectorOperatorsOf(draft, options.data?.vector)
  const cores = useCores(draft.cores)
  const { neutralizations } = useScopeOptions({
    instrumentType: 'EQUITY',
    region: draft.region,
    delay: draft.delay,
    universe: draft.universe,
  })
  const body: SearchLabRequest = labBody(draft, vectorOperators, cores, neutralizations)
  const { preview, current } = useLabPreview('search-lab', body, searchLab.preview, {
    enabled: chosen && options.isSuccess,
  })
  const plan = chosen ? preview.data : undefined

  const add = useAddTask(() => searchLab.addTask({ ...body, simulations: draft.simulations ?? 0 }))
  const ready =
    plan !== undefined &&
    options.isSuccess &&
    preview.isSuccess &&
    current &&
    plan.problems.length === 0 &&
    simulationsValid(draft.simulations, maxSimulations)
  const blocked = !chosen
    ? 'Choose datasets first.'
    : draft.simulations === null
      ? 'Enter the simulations to run.'
      : null

  return (
    <Page>
      <PageHeader
        sticky
        title="Search Lab"
        actions={<AddTaskButtons add={add} disabled={!ready} blocked={blocked} />}
      />
      {options.isError && (
        <ErrorNotice error={options.error} title="Could not read your operators" />
      )}
      <MarketPanel scope={scope} onChange={move}>
        <Checkbox
          label="Only this universe"
          checked={draft.onlyUniverse}
          onChange={(onlyUniverse) => set({ onlyUniverse })}
        />
      </MarketPanel>
      <DatasetsPanel
        ids={draft.datasetIds}
        scope={scope}
        description={
          <>
            Each Alpha reads one field. For two fields from two datasets, start from “Two fields,
            two datasets” in{' '}
            <Link to="/labs/template" className={LINK}>
              Template Lab
            </Link>
            .
          </>
        }
        onApply={(datasetIds, fieldFilter) => set({ datasetIds, fieldFilter })}
        onExplore={choose}
        filter={draft.fieldFilter}
        onClearFilter={() => set({ fieldFilter: null })}
        onRemove={(ids) => set({ datasetIds: stored.datasetIds.filter((x) => !ids.includes(x)) })}
      />
      <SettingsPanel
        draft={stored}
        operators={
          options.data && (
            <OperatorPicker
              options={options.data}
              value={draft.operators}
              simulations={draft.simulations}
              onChange={(operators) => set({ operators })}
            />
          )
        }
        suggested={suggested}
        set={set}
        vector={options.data?.vector ?? []}
        chosenVector={vectorOperators}
        decays={options.data?.decays}
        maxSimulations={maxSimulations}
        plan={plan}
        error={chosen && preview.isError ? preview.error : null}
      />
    </Page>
  )
}

function OperatorPicker({
  options,
  value,
  simulations,
  onChange,
}: {
  options: SearchLabOptions
  value: string[] | null
  simulations: number | null
  onChange: (operators: string[] | null) => void
}) {
  const groups = [
    { label: 'Cross Sectional', names: options.crossSectional },
    { label: 'Time Series', names: options.timeSeries },
    { label: 'Group', names: options.group },
    { label: 'Additional single-input operators', names: options.additional },
  ]
  const defaults = [...options.crossSectional, ...options.timeSeries, ...options.group]
  const all = [...defaults, ...options.additional]
  const selected = value ?? []
  const missing = selected.filter((op) => !all.includes(op))
  return (
    <Disclosure
      summary={
        <>
          Operators{' '}
          <span className="text-body-compact text-ink-subtle">
            {value === null ? 'Automatic' : `${selected.length} selected`}
          </span>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body-compact text-ink-muted">
          Automatic uses Cross Sectional, Time Series and Group operators. Choose specific operators
          to try them in order, then search within that selection. Use Include defaults to keep the
          usual operators too. Fields still use ts_backfill and vector fields need a Vector
          Operator.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={value === null} onClick={() => onChange(null)}>
            Restore automatic
          </Button>
          <Button
            size="sm"
            disabled={defaults.every((op) => selected.includes(op))}
            onClick={() => onChange([...new Set([...selected, ...defaults])])}
          >
            Include defaults
          </Button>
          <Button size="sm" onClick={() => onChange([...new Set([...selected, ...all])])}>
            Select all
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!selected.length}
            onClick={() => onChange([])}
          >
            Clear
          </Button>
        </div>
        {missing.length > 0 && (
          <p className="text-body-compact text-status-warning">
            Search Lab cannot use {missing.join(', ')} on this account. Clear the selection or
            restore automatic.
          </p>
        )}
        {simulations !== null && simulations < selected.length && (
          <p className="text-body-compact text-ink-muted">
            Only the first {simulations} selected operators fit this task. Increase Simulations to
            try them all.
          </p>
        )}
        {groups.map(
          ({ label, names }) =>
            names.length > 0 && (
              <Fieldset key={label} legend={label}>
                <Chips
                  label={label}
                  items={names.map((op) => ({ value: op, label: op }))}
                  value={selected.filter((op) => names.includes(op))}
                  onChange={(next) =>
                    onChange([
                      ...selected.filter((op) => !names.includes(op) || next.includes(op)),
                      ...next.filter((op) => !selected.includes(op)),
                    ])
                  }
                />
              </Fieldset>
            ),
        )}
        <p className="text-body-compact text-ink-subtle">
          For operators that need more fields or custom arguments, use{' '}
          <Link to="/labs/template" className={LINK}>
            Template Lab
          </Link>
          .
        </p>
      </div>
    </Disclosure>
  )
}
