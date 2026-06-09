import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Status = 'met' | 'queued' | 'proposed' | 'blocked'

const ledgerPath = resolve(import.meta.dir, 'significant-improvements.md')
const content = readFileSync(ledgerPath, 'utf8')
const rows = content.split('\n').filter((line) => /^\| C\d+ \|/.test(line))
const counts: Record<Status, number> = {
  met: 0,
  queued: 0,
  proposed: 0,
  blocked: 0,
}

for (const row of rows) {
  const columns = row.split('|').map((column) => column.trim())
  const status = columns[3] as Status

  if (!(status in counts)) {
    throw new Error(`Unknown improvement status "${status}" in row: ${row}`)
  }

  counts[status] += 1
}

const total = rows.length

console.log(
  JSON.stringify(
    {
      total,
      ...counts,
      complete: total === 100 && counts.met === 100,
    },
    null,
    2,
  ),
)

if (total !== 100) {
  throw new Error(`Expected 100 significant improvements, found ${total}`)
}

