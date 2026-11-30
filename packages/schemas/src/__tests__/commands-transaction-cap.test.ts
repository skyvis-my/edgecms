import { describe, expect, it } from 'bun:test'
import { TRANSACTION_MAX_COMMANDS, transactionPayload } from '../commands'

function envelopes(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    type: 'updateEntry' as const,
    payload: { entryId: `entry-${index}`, data: { title: `Title ${index}` } },
    actor: { userId: 'user-1', source: 'admin' as const },
    timestamp: '2026-06-08T00:00:00.000Z',
  }))
}

describe('@edgecms/schemas transaction payload command cap', () => {
  it('publishes the same cap the engine enforces', () => {
    expect(TRANSACTION_MAX_COMMANDS).toBe(100)
  })

  it('accepts a transaction of exactly the cap', () => {
    const payload = transactionPayload({ commands: envelopes(TRANSACTION_MAX_COMMANDS) })
    expect(payload).not.toHaveProperty('issues')
  })

  it('rejects a transaction above the cap instead of publishing an unbounded saga', () => {
    const payload = transactionPayload({ commands: envelopes(TRANSACTION_MAX_COMMANDS + 1) })
    expect(payload).toHaveProperty('issues')
  })
})
