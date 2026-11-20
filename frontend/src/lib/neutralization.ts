export const RISK_NEUTRALIZATIONS: readonly string[] = [
  'REVERSION_AND_MOMENTUM',
  'STATISTICAL',
  'CROWDING',
  'SLOW',
  'FAST',
  'SLOW_AND_FAST',
]

export interface NeutralizationGroup {
  id: 'risk' | 'other'
  label: string
}

export const NEUTRALIZATION_GROUPS: readonly NeutralizationGroup[] = [
  { id: 'risk', label: 'Risk Neutralization' },
  { id: 'other', label: 'Other' },
]

export const neutralizationLabel = (value: string, label?: string): string =>
  label && label !== value
    ? label
    : value
        .split('_')
        .filter(Boolean)
        .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
        .join(' ')

export const groupOf = (value: string): NeutralizationGroup['id'] =>
  RISK_NEUTRALIZATIONS.includes(value) ? 'risk' : 'other'

export function splitNeutralizations<T extends { value: string }>(
  available: readonly T[],
): { group: NeutralizationGroup; items: T[] }[] {
  return NEUTRALIZATION_GROUPS.map((group) => ({
    group,
    items: available.filter((choice) => groupOf(choice.value) === group.id),
  })).filter((block) => block.items.length > 0)
}
