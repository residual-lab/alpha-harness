export function fingerprint(items: readonly unknown[]): string {
  const json = JSON.stringify(items)
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  const hex = (h: number) => (h >>> 0).toString(16).padStart(8, '0')
  return `${items.length}:${hex(b)}${hex(a)}`
}
