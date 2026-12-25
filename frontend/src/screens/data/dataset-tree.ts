export interface TreeSource {
  categories: { id: string; name: string | null }[]
  subcategories: { id: string; name: string | null }[]
  datasets: {
    id: string
    category_id: string | null
    subcategory_id: string | null
  }[]
}

export interface Branch {
  key: string
  id: string
  name: string
  ids: string[]
}

export interface Trunk extends Branch {
  subcategories: Branch[]
  loose: string[]
}

export function parseThemes(raw: string | null): { id: string; name: string }[] {
  if (!raw) return []
  let items: unknown
  try {
    items = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(items)) return []
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
  const themes = new Map<string, string>()
  for (const item of items as unknown[]) {
    const name = item && typeof item === 'object' && 'name' in item ? text(item.name) : text(item)
    const id = item && typeof item === 'object' && 'id' in item ? text(item.id) : ''
    if (id || name) themes.set(id || name, name || id)
  }
  return Array.from(themes, ([id, name]) => ({ id, name }))
}

export function buildThemeTree(
  source: TreeSource,
  rows: { dataset_id: string; themes: string | null }[],
): Trunk[] {
  const available = new Set(source.datasets.map((dataset) => dataset.id))
  const groups = new Map<string, Trunk>()
  for (const row of rows) {
    if (!available.has(row.dataset_id)) continue
    for (const { id, name } of parseThemes(row.themes)) {
      let group = groups.get(id)
      if (!group) {
        const ids: string[] = []
        group = { key: `theme:${id}`, id, name, ids, subcategories: [], loose: ids }
        groups.set(id, group)
      }
      group.ids.push(row.dataset_id)
    }
  }
  return [...groups.values()]
}

export function buildTree(source: TreeSource): Trunk[] {
  const trunks = new Map<string, Trunk>()
  const trunkOf = (id: string | null, name?: string | null) => {
    const key = id ?? ''
    let trunk = trunks.get(key)
    if (!trunk) {
      trunk = {
        key,
        id: key,
        name: name ?? id ?? 'Uncategorised',
        ids: [],
        subcategories: [],
        loose: [],
      }
      trunks.set(key, trunk)
    }
    return trunk
  }
  for (const c of source.categories) trunkOf(c.id, c.name)
  const subcategoryName = new Map(source.subcategories.map((s) => [s.id, s.name]))
  const subcategoryRank = new Map(source.subcategories.map((s, i) => [s.id, i]))
  const branches = new Map<string, Branch>()
  for (const d of source.datasets) {
    const trunk = trunkOf(d.category_id)
    trunk.ids.push(d.id)
    if (!d.subcategory_id) {
      trunk.loose.push(d.id)
      continue
    }
    const key = `${trunk.key}|${d.subcategory_id}`
    let branch = branches.get(key)
    if (!branch) {
      branch = {
        key,
        id: d.subcategory_id,
        name: subcategoryName.get(d.subcategory_id) ?? d.subcategory_id,
        ids: [],
      }
      branches.set(key, branch)
      trunk.subcategories.push(branch)
    }
    branch.ids.push(d.id)
  }
  const rank = (b: Branch) => subcategoryRank.get(b.id) ?? Number.MAX_SAFE_INTEGER
  for (const trunk of trunks.values()) trunk.subcategories.sort((a, b) => rank(a) - rank(b))
  return [...trunks.values()].filter((t) => t.ids.length > 0)
}

export interface Ticked {
  key: string
  name: string
  ids: string[]
}

export interface TickedBranch {
  key: string
  name: string | null
  whole: Ticked | null
  datasets: Ticked[]
}

export interface TickedTrunk {
  key: string
  name: string | null
  whole: Ticked | null
  branches: TickedBranch[]
}

export function summarize(
  tree: Trunk[],
  value: string[],
  nameOf: (id: string) => string,
): TickedTrunk[] {
  const chosen = new Set(value)
  const covered = new Set<string>()
  const pick = (key: string, name: string, ids: string[]): Ticked => {
    for (const id of ids) covered.add(id)
    return { key, name, ids }
  }
  const all = (ids: string[]) => ids.length > 1 && ids.every((id) => chosen.has(id))
  const datasets = (ids: string[]) =>
    ids.filter((id) => chosen.has(id)).map((id) => pick(`d:${id}`, nameOf(id), [id]))
  const summary: TickedTrunk[] = []
  for (const trunk of tree) {
    if (!trunk.ids.some((id) => chosen.has(id))) continue
    if (all(trunk.ids)) {
      summary.push({
        key: trunk.key,
        name: trunk.name,
        whole: pick(`c:${trunk.key}`, trunk.name, trunk.ids),
        branches: [],
      })
      continue
    }
    const branches: TickedBranch[] = []
    for (const branch of trunk.subcategories) {
      if (!branch.ids.some((id) => chosen.has(id))) continue
      const whole = all(branch.ids)
      branches.push({
        key: branch.key,
        name: branch.name,
        whole: whole ? pick(`s:${branch.key}`, branch.name, branch.ids) : null,
        datasets: whole ? [] : datasets(branch.ids),
      })
    }
    const loose = datasets(trunk.loose)
    if (loose.length)
      branches.push({ key: `${trunk.key}|`, name: null, whole: null, datasets: loose })
    summary.push({ key: trunk.key, name: trunk.name, whole: null, branches })
  }
  const unknown = value.filter((id) => !covered.has(id))
  if (unknown.length) {
    summary.push({
      key: 'unknown',
      name: null,
      whole: null,
      branches: [{ key: 'unknown|', name: null, whole: null, datasets: datasets(unknown) }],
    })
  }
  return summary
}

export function datasetNames(rows: { dataset_id: string; name: string | null }[]) {
  return new Map(
    rows.map((r) => [
      r.dataset_id,
      r.name && r.name !== r.dataset_id ? `${r.name} (${r.dataset_id})` : r.dataset_id,
    ]),
  )
}
