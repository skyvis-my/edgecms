import { readFileSync } from 'node:fs'

export type CandidateCheckResult = {
  total: number
  met: number
  queued: number
  proposed: number
  blocked: number
  complete: boolean
}

const STATUS_PATTERN = /^\| C\d{3} \| [^|]+ \| ([^|]+) \|/gm
const DEFAULT_TARGET = 100

export function countGoalBuddyCandidates(markdown: string): CandidateCheckResult {
  const counts = { total: 0, met: 0, queued: 0, proposed: 0, blocked: 0 }
  for (const match of markdown.matchAll(STATUS_PATTERN)) {
    const status = match[1]?.trim()
    counts.total += 1
    if (status === 'met') counts.met += 1
    if (status === 'queued') counts.queued += 1
    if (status === 'proposed') counts.proposed += 1
    if (status === 'blocked') counts.blocked += 1
  }
  const target = getCandidateTarget(markdown)
  return { ...counts, complete: counts.total === target && counts.met === target }
}

export function validateCandidateTarget(markdown: string): string[] {
  const result = countGoalBuddyCandidates(markdown)
  const target = getCandidateTarget(markdown)
  const errors: string[] = []
  if (result.total < target && !markdown.includes('not_enough_evidence')) {
    errors.push(`candidate ledger under ${target} without not_enough_evidence`)
  }
  if (result.complete && (result.queued > 0 || result.proposed > 0 || result.blocked > 0)) {
    errors.push('complete ledger cannot contain queued, proposed, or blocked rows')
  }
  return errors
}

export function validateGoalCompletionGate(markdown: string, state: string): string[] {
  const result = countGoalBuddyCandidates(markdown)
  const goalDone = /^goal:\n(?:  .*\n)*  status:\s*done\b/m.test(state)
  const activeTaskCleared = /^active_task:\s*null\s*$/m.test(state)
  const finalAuditComplete = /^final_audit:\n(?:  .*\n)*  full_outcome_complete:\s*true\b/m.test(state)
  const errors: string[] = []

  if (!result.complete && (goalDone || activeTaskCleared || finalAuditComplete)) {
    errors.push('state completion gate set before candidate ledger complete')
  }

  if (result.complete && !(goalDone && activeTaskCleared && finalAuditComplete)) {
    errors.push(
      'complete ledger requires goal.status done, active_task null, and final full_outcome_complete true'
    )
  }

  return errors
}

function getCandidateTarget(markdown: string): number {
  const match = markdown.match(/target_total:\s*(\d+)/)
  return match ? Number(match[1]) : DEFAULT_TARGET
}

if (import.meta.main) {
  const path =
    process.argv[2] ?? 'docs/goals/sonicjs-differentiator-loop/significant-improvements.md'
  const markdown = readFileSync(path, 'utf8')
  const statePath = process.argv[3]
  const errors = [
    ...validateCandidateTarget(markdown),
    ...(statePath ? validateGoalCompletionGate(markdown, readFileSync(statePath, 'utf8')) : []),
  ]
  if (errors.length > 0) {
    console.error(errors.join('\n'))
    process.exit(1)
  }
  console.log(JSON.stringify(countGoalBuddyCandidates(markdown)))
}
