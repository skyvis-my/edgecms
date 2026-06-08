import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Status = 'met' | 'queued' | 'proposed' | 'blocked'

const goalDir = import.meta.dir
const ledgerPath = resolve(goalDir, 'significant-improvements.md')
const statePath = resolve(goalDir, 'state.yaml')
const ledger = readFileSync(ledgerPath, 'utf8')
const state = readFileSync(statePath, 'utf8')

const rows = ledger.split('\n').filter((line) => /^\| C\d{3} \|/.test(line))
const counts: Record<Status, number> = {
  met: 0,
  queued: 0,
  proposed: 0,
  blocked: 0,
}
const ids = new Set<string>()
const badRows: string[] = []

for (const row of rows) {
  const columns = row.split('|').map((column) => column.trim())
  const id = columns[1]
  const status = columns[3] as Status
  const verification = columns[8]
  const claimHygiene = columns[9]
  const memoryLesson = columns[10]

  ids.add(id)

  if (!(status in counts)) {
    badRows.push(`${id}: unknown status ${status}`)
    continue
  }

  counts[status] += 1

  if (!verification || verification === 'TBD') {
    badRows.push(`${id}: missing verification`)
  }

  if (!claimHygiene || claimHygiene === 'TBD') {
    badRows.push(`${id}: missing claim hygiene`)
  }

  if (!memoryLesson || !['none', 'proposed'].includes(memoryLesson)) {
    badRows.push(`${id}: memory lesson candidate must be none or proposed`)
  }
}

const missingIds: string[] = []
for (let id = 101; id <= 600; id += 1) {
  const candidateId = `C${id}`
  if (!ids.has(candidateId)) {
    missingIds.push(candidateId)
  }
}

const forbiddenClaims = [
  /npm package is published/i,
  /deployed proof complete/i,
  /marketplace is available/i,
  /public plugin routes enabled/i,
  /Strapi-level parity (is )?(available|complete|shipped|supported)/i,
  /untrusted plugin sandboxing is supported/i,
]
const forbiddenMatches = forbiddenClaims
  .filter((pattern) => pattern.test(ledger) || pattern.test(state))
  .map((pattern) => pattern.source)

const complete =
  rows.length === 500 &&
  missingIds.length === 0 &&
  counts.met === 500 &&
  counts.queued === 0 &&
  counts.proposed === 0 &&
  counts.blocked === 0 &&
  /status: done/.test(state) &&
  /active_task: null/.test(state) &&
  /full_outcome_complete: true/.test(state)

const result = {
  total: rows.length,
  ...counts,
  missingIds,
  badRows,
  forbiddenMatches,
  complete,
}

console.log(JSON.stringify(result, null, 2))

if (rows.length !== 500) {
  throw new Error(`Expected 500 significant improvements, found ${rows.length}`)
}

if (missingIds.length > 0) {
  throw new Error(`Missing candidate ids: ${missingIds.join(', ')}`)
}

if (badRows.length > 0) {
  throw new Error(`Invalid candidate rows: ${badRows.join('; ')}`)
}

if (forbiddenMatches.length > 0) {
  throw new Error(`Forbidden overclaim patterns found: ${forbiddenMatches.join(', ')}`)
}
