/**
 * Regression tests: redriving an EXHAUSTED OUTBOX dead-letter.
 *
 * Two defects compound here. `outbox.repository.routeExhausted()` records the
 * outbox intent (`{ outboxEventId, eventType, tenantId, reason, event }`) —
 * which is NOT a `WebhookQueueMessage` — while `redriveDeadDeliveries()` does:
 *
 *   const body = JSON.parse(row.payload) as WebhookQueueMessage
 *   await queue.send({ body })
 *   await deleteDeadDelivery(...)
 *
 * so the "redrive" pushes a body with no webhookId/eventPayload/webhookUrl onto
 * the queue (the consumer poison-handles it) and then DELETES the dead row,
 * destroying the only record that says the event was owed. Meanwhile the
 * webhook_outbox row stays terminal ('failed'), so the real replay path never
 * sees it either.
 *
 * Required behaviour, pinned here:
 *  - the dead-letter payload and the requeue input are ONE shape by
 *    construction (a tagged intent produced by the same module that reads it);
 *  - redrive restores the outbox row to 'pending' with a fresh relay budget
 *    (subscriptions are re-resolved at relay time, so the message shape is
 *    correct by construction) instead of forging a queue body;
 *  - the recoverable row is deleted ONLY once the re-enqueue is proven.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '../../database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { webhookOutbox } from '../../database/schema/webhooks.schema'
import { eq } from 'drizzle-orm'
import {
  MAX_OUTBOX_ATTEMPTS,
  outboxRepository,
  parseOutboxDeadLetterIntent,
} from '../../webhooks/outbox.repository'
import { redriveDeadDeliveries } from '../../webhooks/dead-letter.repository'

let harness: RealD1Harness
let db: Database

const EVENT_ID = 'evt-exhausted-1'

async function deadIds(): Promise<string[]> {
  const result = await harness.execute('SELECT id FROM dead_deliveries ORDER BY id')
  return result.rows.map((r) => String(r[0]))
}

async function readOutbox(eventId = EVENT_ID) {
  const rows = await db
    .select()
    .from(webhookOutbox)
    .where(eq(webhookOutbox.eventId, eventId))
    .all()
  return rows[0]
}

async function seedExhaustedRow(eventId = EVENT_ID) {
  await harness.execute(
    'INSERT INTO webhook_outbox (id, event_id, event_type, payload, tenant_scope, command_id, status, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
    [
      `row-${eventId}`,
      eventId,
      'entry.created',
      JSON.stringify({
        event: 'entry.created',
        metadata: { syncChannel: 'global', outboxEventId: eventId },
        after: { id: 'entry-1' },
        before: null,
      }),
      'global',
      'cmd-1',
      'pending',
      MAX_OUTBOX_ATTEMPTS,
      '2025-01-01T00:00:00.000Z',
    ]
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

describe('outbox dead-letter intent is self-describing', () => {
  it('exhaustion records a tagged intent carrying the original event + command', async () => {
    await seedExhaustedRow()
    // claimPending routes at-or-past the ceiling rows to dead_deliveries.
    const claimed = await outboxRepository.claimPending(db, 5)
    expect(claimed).toHaveLength(0)

    const ids = await deadIds()
    expect(ids).toHaveLength(1)
    const rows = await harness.execute('SELECT payload FROM dead_deliveries')
    const payload = JSON.parse(String(rows.rows[0]![0]))

    expect(payload.kind).toBe('outbox_intent')
    expect(payload.outboxEventId).toBe(EVENT_ID)
    expect(payload.commandId).toBe('cmd-1')
    expect(payload.event).toMatchObject({ event: 'entry.created' })

    const intent = parseOutboxDeadLetterIntent(payload)
    expect(intent?.eventId).toBe(EVENT_ID)
    expect(intent?.event).toMatchObject({ event: 'entry.created' })
  })
})

describe('redriveDeadDeliveries with an outbox intent', () => {
  it('restores untagged outbox intents written by previous Workers', async () => {
    await seedExhaustedRow()
    await outboxRepository.claimPending(db, 5)
    await harness.execute("UPDATE dead_deliveries SET payload = json_remove(payload, '$.kind', '$.commandId')")
    const send = vi.fn()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: { send } as unknown as Queue },
      { scope: { tenantId: 'global' } }
    )

    expect(result).toEqual({ redriven: 1, failed: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(await readOutbox()).toMatchObject({ status: 'pending', attempts: 0 })
    expect(await deadIds()).toEqual([])
  })

  it('re-queues through the outbox instead of forging a queue body, and proves it before deleting', async () => {
    await seedExhaustedRow()
    await outboxRepository.claimPending(db, 5)
    expect((await readOutbox())?.status).toBe('failed')
    expect(await deadIds()).toHaveLength(1)

    const send = vi.fn(async () => undefined)
    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: { send } as unknown as Queue },
      { scope: { allTenants: true } }
    )

    expect(result).toEqual({ redriven: 1, failed: 0 })
    // No queue message is forged from the intent — the relay resolves the
    // current subscriptions and builds the real message shape.
    expect(send).not.toHaveBeenCalled()
    const row = await readOutbox()
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(0)
    expect(row?.payload).toMatchObject({ event: 'entry.created' })
    // The dead row goes away only because the requeue was proven.
    expect(await deadIds()).toEqual([])
  })

  it('rebuilds the outbox row when the terminal one was already pruned', async () => {
    await seedExhaustedRow()
    await outboxRepository.claimPending(db, 5)
    await harness.execute('DELETE FROM webhook_outbox WHERE event_id = ?1', [EVENT_ID])
    expect(await readOutbox()).toBeUndefined()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: { send: vi.fn(async () => undefined) } as unknown as Queue },
      { scope: { allTenants: true } }
    )

    expect(result.redriven).toBe(1)
    const row = await readOutbox()
    expect(row?.status).toBe('pending')
    expect(row?.eventType).toBe('entry.created')
    expect(row?.tenantScope).toBe('global')
    expect(await deadIds()).toEqual([])
  })

  it('keeps the recoverable row when the re-enqueue cannot be proven', async () => {
    // An intent whose event body is gone cannot be rebuilt into a queueable
    // outbox row — the dead row is the only evidence, so it must survive.
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      [
        'intent-broken',
        'webhook-delivery',
        JSON.stringify({
          kind: 'outbox_intent',
          outboxEventId: 'evt-broken-1',
          eventType: 'entry.created',
          tenantId: 'global',
          reason: 'outbox_attempts_exhausted',
          event: null,
        }),
        'exhausted',
        10,
        1,
        'global',
      ]
    )
    const send = vi.fn(async () => undefined)

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: { send } as unknown as Queue },
      { scope: { allTenants: true } }
    )

    expect(result).toEqual({ redriven: 0, failed: 1 })
    expect(await deadIds()).toEqual(['intent-broken'])
    expect(await readOutbox('evt-broken-1')).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps an untagged queue-message row that can never fit the queue cap', async () => {
    // Legacy / consumer-written payloads take the raw-send branch. An oversize
    // one used to be sent (rejected by the queue) and then deleted, destroying
    // the only copy of the delivery.
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      [
        'oversize-1',
        'webhook-delivery',
        JSON.stringify({
          webhookId: 'wh-1',
          webhookUrl: 'https://example.com/hook',
          eventPayload: { id: 'evt-big', event: 'entry.created', blob: 'z'.repeat(300 * 1024) },
          tenantId: 'global',
        }),
        'sizeExceeded',
        5,
        1,
        'global',
      ]
    )
    const send = vi.fn(async () => undefined)

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: { send } as unknown as Queue },
      { scope: { allTenants: true } }
    )

    expect(result).toEqual({ redriven: 0, failed: 1 })
    expect(send).not.toHaveBeenCalled()
    expect(await deadIds()).toEqual(['oversize-1'])
  })

  it('refuses to report success without a provable row', async () => {
    const intent = {
      eventId: 'evt-unprovable',
      eventType: 'entry.created',
      tenantScope: 'global',
      commandId: null,
      event: { event: 'entry.created' },
    }
    // No select capability => nothing can be proven => no delete is justified.
    expect(await outboxRepository.requeueForRedrive({} as unknown as Database, intent)).toBe(false)
    expect(await outboxRepository.requeueForRedrive(db, null)).toBe(false)
    expect(await readOutbox('evt-unprovable')).toBeUndefined()
  })
})
