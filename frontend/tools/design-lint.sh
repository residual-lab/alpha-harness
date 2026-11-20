#!/bin/sh
set -eu
target=$(cd "$(dirname "${1:?path to DESIGN.md}")" && pwd)/$(basename "$1")

pnpm --silent --dir frontend exec design.md lint --format=json "$target" | node -e '
  let raw = ""
  process.stdin.on("data", (chunk) => (raw += chunk)).on("end", () => {
    const findings = (JSON.parse(raw).findings ?? []).filter((f) => f.severity !== "info")
    const where = (f) => (f.path ? f.path + ": " : "")
    const advisory = findings.filter((f) => f.rule === "contrast-ratio")
    const structural = findings.filter((f) => f.rule !== "contrast-ratio")

    for (const f of advisory) {
      console.error(`advisory (WCAG 2, not this system’s standard): ${where(f)}${f.message}`)
    }
    for (const f of structural) console.error(`${f.severity}: ${where(f)}${f.message}`)

    if (structural.length > 0) {
      console.error(
        `\nDESIGN.md: ${structural.length} issue(s). See: pnpm --dir frontend exec design.md spec`,
      )
      process.exit(1)
    }
  })
'

node frontend/tools/contrast.ts "$target"
