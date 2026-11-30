import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createMockEnv, createMockQueue } from '../../../test-utils/mock-env'
import { MAX_OUTBOX_ATTEMPTS, outboxRepository } from '@/webhooks/outbox.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { buildMessagesForEvent, initWebhookProducer, type WebhookQueueMessage } from '@/webhooks/queue-producer'
import type { EventListener } from '@/webhooks/event-bus'
import { handleQueue } from '@/webhooks/queue-consumer'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import {
  recordDeadDelivery,
  listDeadDeliveries,
  redriveDeadDeliveries,
} from '@/webhooks/dead-letter.repository'

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

// Apply the real schema to SQLite for outbox, queue consumption and redrive
// assertions. Queue delivery and the receiving HTTP endpoint are simulated.

let harness: RealD1Harness
let db: Database
let queue: ReturnType<typeof createMockQueue>

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  queue = createMockQueue()
})

afterEach(() => {
  vi.restoreAllMocks()
  harness?.close()
})

function publishedDelivery(): WebhookQueueMessage {
  return {
    webhookId: 'publish-hook',
    webhookUrl: 'https://example.com/webhooks',
    tenantId: 'global',
    maxRetries: 5,
    timeout: 30,
    eventPayload: {
      id: 'published-1',
      event: 'entry.published',
      timestamp: new Date().toISOString(),
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    },
  }
}

async function createPublishSubscription() {
  const timestamp = new Date().toISOString()
  return webhooksRepository.create(db, {
    id: 'publish-hook', tenantId: 'global', url: 'https://example.com/webhooks',
    events: ['entry.published'], secret: 'test-signing-secret', createdAt: timestamp, updatedAt: timestamp,
  })
}

function makeQueueDelivery(body: WebhookQueueMessage, attempts = 1) {
  const message = { body, attempts, ack: vi.fn(), retry: vi.fn() }
  const batch = { messages: [message] } as unknown as MessageBatch<WebhookQueueMessage>
  return { message, batch }
}

describe('webhook outbox durability (real D1)', () => {
  it('enqueue then claimPending returns the pending row', async () => {
    await outboxRepository.enqueue(db, {
      eventId: 'evt-1',
      eventType: 'entry.created',
      payload: { hello: 'world' },
      tenantScope: 'global',
    })
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-1'])
    expect(claimed[0]!.status).toBe('pending')
    expect(claimed[0]!.payload).toEqual({ hello: 'world' })
  })

  it('double-enqueue of the same eventId is idempotent (UNIQUE constraint)', async () => {
    const entry = {
      eventId: 'evt-dup',
      eventType: 'entry.updated',
      payload: { n: 1 },
      tenantScope: 'global',
    }
    await outboxRepository.enqueue(db, entry)
    await outboxRepository.enqueue(db, entry)
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.filter((r) => r.eventId === 'evt-dup')).toHaveLength(1)
  })

  it('markSent removes the row from the pending claim', async () => {
    await outboxRepository.enqueue(db, { eventId: 'a', eventType: 'e', payload: {}, tenantScope: 'global' })
    await outboxRepository.enqueue(db, { eventId: 'b', eventType: 'e', payload: {}, tenantScope: 'global' })
    await outboxRepository.markSent(db, 'a')
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId).sort()).toEqual(['b'])
  })

  it('markFailed with a future backoff is skipped by claimPending', async () => {
    await outboxRepository.enqueue(db, { eventId: 'bo', eventType: 'e', payload: {}, tenantScope: 'global' })
    const future = new Date(Date.now() + 60_000).toISOString()
    await outboxRepository.markFailed(db, 'bo', future)
    expect(await outboxRepository.claimPending(db, 20)).toEqual([])
    // Once the backoff elapses, the row is claimable again.
    const past = new Date(Date.now() - 1000).toISOString()
    await outboxRepository.markFailed(db, 'bo', past)
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['bo'])
    expect(claimed[0]!.attempts).toBeGreaterThanOrEqual(2)
  })

  it('replays a publish event after a transient subscription query failure', async () => {
    await createPublishSubscription()
    await outboxRepository.enqueue(db, {
      eventId: 'published-1', eventType: 'entry.published', tenantScope: 'global',
      payload: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    })
    const prepare = harness.db.prepare.bind(harness.db)
    const fault = vi.spyOn(harness.db, 'prepare').mockImplementation((statement) => {
      if (statement.includes('from "webhooks"')) throw new Error('Subscription query unavailable')
      return prepare(statement)
    })

    expect(await relayOutbox(db, queue, (event) => buildMessagesForEvent(db, event)))
      .toEqual({ relayed: 0, pending: 1 })
    expect(queue.sendBatch).not.toHaveBeenCalled()
    const afterFailure = await harness.execute('SELECT status, attempts FROM webhook_outbox')
    expect(afterFailure.rows).toEqual([['pending', 1]])

    fault.mockRestore()
    await harness.execute('UPDATE webhook_outbox SET next_attempt_at = NULL')
    expect(await relayOutbox(db, queue, (event) => buildMessagesForEvent(db, event)))
      .toEqual({ relayed: 1, pending: 0 })
    expect(queue.sendBatch).toHaveBeenCalledWith([{
      body: expect.objectContaining({ webhookId: 'publish-hook', eventPayload: expect.objectContaining({ id: 'published-1' }) }),
    }])
  })

  it('keeps an exhausted intent pending until the dead-letter write succeeds', async () => {
    await outboxRepository.enqueue(db, {
      eventId: 'exhausted', eventType: 'entry.published', payload: {}, tenantScope: 'global',
    })
    await harness.execute('UPDATE webhook_outbox SET attempts = ?', [MAX_OUTBOX_ATTEMPTS])
    await harness.execute(`CREATE TRIGGER unavailable BEFORE INSERT ON dead_deliveries
      BEGIN SELECT RAISE(ABORT, 'dead-letter storage unavailable'); END`)

    expect(await outboxRepository.claimPending(db)).toEqual([])
    expect((await harness.execute('SELECT status FROM webhook_outbox')).rows).toEqual([['pending']])
    expect(await listDeadDeliveries(harness.db, 20, { allTenants: true })).toEqual([])

    await harness.execute('DROP TRIGGER unavailable')
    await harness.execute('UPDATE webhook_outbox SET next_attempt_at = NULL')
    expect(await outboxRepository.claimPending(db)).toEqual([])
    expect((await harness.execute('SELECT status FROM webhook_outbox')).rows).toEqual([['failed']])
    expect(await listDeadDeliveries(harness.db, 20, { allTenants: true })).toHaveLength(1)
  })

  it('sees a subscription committed by a different worker before the next publish', async () => {
    let publish: EventListener | undefined
    initWebhookProducer({
      on(eventType, listener) {
        if (eventType === 'entry.published') publish = listener
      },
    }, harness.db, queue)
    const { eventPayload } = publishedDelivery()
    await publish!(eventPayload)
    expect(queue.sendBatch).not.toHaveBeenCalled()

    await createPublishSubscription()
    await publish!({ ...eventPayload, id: 'published-2' })
    expect(queue.sendBatch).toHaveBeenCalledTimes(1)
  })
})

describe('publish webhook consumption (real D1 and simulated receiver)', () => {
  it('persists a successful delivery and acknowledges its replay without another POST', async () => {
    await createPublishSubscription()
    const receiver = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('OK'))
    const env = createMockEnv({ DB: harness.db })
    const body = publishedDelivery()
    const first = makeQueueDelivery(body)
    await handleQueue(first.batch, env)

    expect((await harness.execute('SELECT status, response_status, attempts FROM webhook_deliveries')).rows)
      .toEqual([['delivered', 200, 1]])
    expect(first.message.ack).toHaveBeenCalledTimes(1)
    expect(first.message.retry).not.toHaveBeenCalled()

    const duplicate = makeQueueDelivery(body)
    await handleQueue(duplicate.batch, env)
    expect(duplicate.message.ack).toHaveBeenCalledTimes(1)
    expect(receiver).toHaveBeenCalledTimes(1)
  })

  it('allows only one receiver call when duplicate queue messages race to retry a pending delivery', async () => {
    await createPublishSubscription()
    const body = publishedDelivery()
    await harness.execute(`INSERT INTO webhook_deliveries
      (id, webhook_id, event_id, event_type, payload, status, attempts, last_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)`, [
      'delivery-1', body.webhookId, body.eventPayload.id, body.eventPayload.event,
      JSON.stringify(body.eventPayload), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ])
    const receiver = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('OK'))
    const env = createMockEnv({ DB: harness.db })
    const first = makeQueueDelivery(body, 1)
    const duplicate = makeQueueDelivery(body, 1)
    await Promise.all([handleQueue(first.batch, env), handleQueue(duplicate.batch, env)])

    expect(receiver).toHaveBeenCalledTimes(1)
    expect((await harness.execute('SELECT status FROM webhook_deliveries')).rows).toEqual([['delivered']])
  })
})

describe('dead-letter queue persistence (real D1 + mock queue)', () => {
  it('recordDeadDelivery persists and listDeadDeliveries reads it back', async () => {
    const ok = await recordDeadDelivery(harness.db, {
      payload: { eventId: 'poison', eventType: 'entry.created' },
      error: 'exhausted retries',
      attempts: 5,
    })
    expect(ok).toBe(true)
    // RESTATED for the fail-closed scope contract (DEFECT 2/5): reads now
    // REQUIRE an explicit scope; this payload has no tenant, so the smoke
    // test opts into the explicit cross-tenant system read.
    const rows = await listDeadDeliveries(harness.db, 50, { allTenants: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.queue).toBe('webhook-delivery')
    expect(rows[0]!.error).toBe('exhausted retries')
    expect(rows[0]!.attempts).toBe(5)
    expect(JSON.parse(rows[0]!.payload)).toEqual({ eventId: 'poison', eventType: 'entry.created' })
  })

  it('redriveDeadDeliveries re-enqueues onto the queue and deletes the rows', async () => {
    const payload = publishedDelivery()
    await recordDeadDelivery(harness.db, { payload, error: 'x', attempts: 3 })
    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue },
      { limit: 50, scope: { allTenants: true } }
    )
    expect(result).toEqual({ redriven: 1, failed: 0 })
    expect(queue.send).toHaveBeenCalledWith(payload, { contentType: 'json' })
    expect(await listDeadDeliveries(harness.db, 50, { allTenants: true })).toEqual([])
  })
})
