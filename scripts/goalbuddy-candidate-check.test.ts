import { describe, expect, it } from 'bun:test'
import { countGoalBuddyCandidates, validateCandidateTarget } from './goalbuddy-candidate-check'

const row = (id: number, status: string) =>
  `| C${String(id).padStart(3, '0')} | both | ${status} | Title | Outcome | files | low | test | proof |\n`

describe('goalbuddy candidate check', () => {
  it('counts candidate statuses', () => {
    const markdown = row(1, 'met') + row(2, 'queued') + row(3, 'proposed') + row(4, 'blocked')

    expect(countGoalBuddyCandidates(markdown)).toMatchObject({
      total: 4,
      met: 1,
      queued: 1,
      proposed: 1,
      blocked: 1,
      complete: false,
    })
  })

  it('rejects under-target ledgers without not_enough_evidence', () => {
    expect(validateCandidateTarget(row(1, 'met'))).toEqual([
      'candidate ledger under 100 without not_enough_evidence',
    ])
  })

  it('uses explicit target_total when present', () => {
    const markdown = 'target_total: 2\n' + row(1, 'met') + row(2, 'met')

    expect(countGoalBuddyCandidates(markdown)).toMatchObject({
      total: 2,
      met: 2,
      complete: true,
    })
  })

  it('reports explicit target_total in validation errors', () => {
    expect(validateCandidateTarget('target_total: 500\n' + row(1, 'met'))).toEqual([
      'candidate ledger under 500 without not_enough_evidence',
    ])
  })

  it('allows under-target ledgers when evidence is exhausted explicitly', () => {
    expect(validateCandidateTarget(`${row(1, 'met')}\nnot_enough_evidence`)).toEqual([])
  })
})
