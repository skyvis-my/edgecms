/**
 * Regression tests: dead-letter persistence + admin redrive mechanics.
 */

import { describe, expect, it, vi } from 'bun:test'
import {
  recordDeadDelivery,
  redriveDeadDeliveries,
} from './dead-letter.repository'

function createDb(rows: Array<Record<string, unknown>>) {
  const statements: Array<{ sql: string; args: unknown[] }> = []
  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...args: unknown[]) => {
        statements.push({ sql, args })
        return {
          run: vi.fn().mockResolvedValue({ success: true }),
          all: vi.fn().mockResolvedValue({ results: rows }),
        }
      },
    })),
  }
  return { db: db as unknown as D1Database, statements }
}

describe('recordDeadDelivery', () => {
  it('inserts into dead_deliveries with the exact migration columns', async () => {
    const { db, statements } = createDb([])

    const ok = await recordDeadDelivery(db, {
      payload: { webhookId: 'w1' },
      error: 'boom',
      attempts: 5,
    })

    expect(ok).toBe(true)
    expect(statements).toHaveLength(1)
    expect(statements[0]?.sql).toBe(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
    )
    const args = statements[0]?.args as unknown[]
    expect(typeof args[0]).toBe('string')
    expect(args[1]).toBe('webhook-delivery')
    expect(JSON.parse(args[2] as string)).toEqual({ webhookId: 'w1' })
    expect(args[3]).toBe('boom')
    expect(args[4]).toBe(5)
    expect(typeof args[5]).toBe('number')
  })

  it('degrades to false on drivers without prepare (never throws)', async () => {
    expect(await recordDeadDelivery(undefined, { payload: {} })).toBe(false)
    expect(await recordDeadDelivery({} as D1Database, { payload: {} })).toBe(false)
  })
})

describe('redriveDeadDeliveries', () => {
  it('re-enqueues dead rows and deletes them after a successful send', async () => {
    const rows = [
      {
        id: 'dead-1',
        queue: 'webhook-delivery',
        payload: JSON.stringify({ webhookId: 'w1', tenantId: 'global' }),
        error: 'boom',
        attempts: 5,
        created_at: 1,
      },
    ]
    const { db, statements } = createDb(rows)
    const send = vi.fn().mockResolvedValue(undefined)
    const env = { DB: db, WEBHOOK_QUEUE: { send } as unknown as Queue }

    const result = await redriveDeadDeliveries(env as never)

    expect(result).toEqual({ redriven: 1, failed: 0 })
    expect(send).toHaveBeenCalledWith({ body: { webhookId: 'w1', tenantId: 'global' } })
    const deleteStatement = statements.find((s) => s.sql.startsWith('DELETE'))
    expect(deleteStatement?.args).toEqual(['dead-1'])
  })

  it('keeps rows that fail to send (contained per-row failure)', async () => {
    const rows = [
      {
        id: 'dead-1',
        queue: 'webhook-delivery',
        payload: JSON.stringify({ webhookId: 'w1' }),
        error: null,
        attempts: 5,
        created_at: 1,
      },
      {
        id: 'dead-2',
        queue: 'webhook-delivery',
        payload: 'not-json',
        error: null,
        attempts: 5,
        created_at: 2,
      },
    ]
    const { db, statements } = createDb(rows)
    const send = vi.fn().mockResolvedValue(undefined)
    const env = { DB: db, WEBHOOK_QUEUE: { send } as unknown as Queue }

    const result = await redriveDeadDeliveries(env as never)

    expect(result).toEqual({ redriven: 1, failed: 1 })
    expect(statements.filter((s) => s.sql.startsWith('DELETE')).map((s) => s.args[0])).toEqual([
      'dead-1',
    ])
  })
})