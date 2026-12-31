export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** Squarified treemap: areas in proportion to `value`, tiles as near square as they go. */
export function squarify<T>(
  items: T[],
  value: (item: T) => number,
  box: Box,
): (Box & { item: T })[] {
  const sorted = items.filter((i) => value(i) > 0).sort((a, b) => value(b) - value(a))
  const total = sorted.reduce((sum, i) => sum + value(i), 0)
  if (!total || box.width <= 0 || box.height <= 0) return []
  const scale = (box.width * box.height) / total
  const area = (item: T) => value(item) * scale

  const placed: (Box & { item: T })[] = []
  let { x, y, width, height } = box
  let start = 0
  while (start < sorted.length) {
    const side = Math.min(width, height)
    let end = start
    let sum = 0
    let worst = Number.POSITIVE_INFINITY
    const largest = area(sorted[start] as T)
    while (end < sorted.length) {
      const next = area(sorted[end] as T)
      const grown = sum + next
      const ratio = Math.max(
        (side * side * largest) / (grown * grown),
        (grown * grown) / (side * side * next),
      )
      if (ratio > worst) break
      worst = ratio
      sum = grown
      end += 1
    }

    const depth = sum / side
    const beside = width >= height
    let offset = 0
    for (const item of sorted.slice(start, end)) {
      const length = area(item) / depth
      placed.push(
        beside
          ? { item, x, y: y + offset, width: depth, height: length }
          : { item, x: x + offset, y, width: length, height: depth },
      )
      offset += length
    }
    if (beside) {
      x += depth
      width -= depth
    } else {
      y += depth
      height -= depth
    }
    start = end
  }
  return placed
}
