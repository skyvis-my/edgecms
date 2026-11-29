/**
 * Regression tests: outbox replay must reuse the ORIGINAL event id.
 *
 * The live path (eventBus.emit) and the recovery path (outbox relay) must
 * produce the SAME eventPayload.id, otherwise the consumer's
 * (eventId, webhookId) dedup cannot collapse a replayed delivery and the
 * webhook receiver gets duplicates after a crash/recovery.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { eventBus } from './event-bus'
import { outboxRepository } from './outbox.repository'
import { relayOutbox } from './outbox-relay'
import type { WebhookQueueMessage } from './queue-producer'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
  eventBus.removeAllListeners()
})

describe('outbox replay id stability', () => {
  it('relayed message id equals the original live event id', async () => {
    const outboxEventId = '11111111-2222-3333-4444-555555555555'

    // Live path: the engine emits with metadata.outboxEventId.
    let liveEventId: string | undefined
    eventBus.on('entry.created', (event) => {
      liveEventId = event.id
    })
    await eventBus.emitSync('entry.created', {
      after: { id: 'e1' },
      metadata: { syncChannel: 'global', outboxEventId },
    })
    expect(liveEventId).toBe(outboxEventId)

    // Recovery path: the durable outbox row for the same event.
    await outboxRepository.enqueue(db, {
      eventId: outboxEventId,
      eventType: 'entry.created',
      payload: {
        event: 'entry.created',
        metadata: { syncChannel: 'global', outboxEventId },
        after: { id: 'e1' },
        before: null,
      },
      tenantScope: 'global',
    })

    const sentBodies: WebhookQueueMessage[] = []
    const queue = {
      sendBatch: vi.fn(async (batch: Array<{ body: WebhookQueueMessage }>) => {
        sentBodies.push(...batch.map((m) => m.body))
      }),
    }
    const result = await relayOutbox(
      db,
      queue as never,
      async (event) => [
        {
          webhookId: 'w1',
          eventPayload: event,
          webhookUrl: 'https://example.com/hook',
          maxRetries: 5,
          timeout: 30,
          tenantId: 'global',
        },
      ]
    )

    expect(result.relayed).toBe(1)
    expect(sentBodies).toHaveLength(1)
    expect(sentBodies[0]!.eventPayload.id).toBe(liveEventId!)
    expect(sentBodies[0]!.eventPayload.id).toBe(outboxEventId)
  })

  it('eventBus.emit without outboxEventId still mints a unique id', async () => {
    const ids: string[] = []
    eventBus.on('entry.updated', (event) => {
      ids.push(event.id)
    })
    await eventBus.emitSync('entry.updated', { metadata: { syncChannel: 'global' } })
    await eventBus.emitSync('entry.updated', { metadata: { syncChannel: 'global' } })
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('relay falls back to row.eventId for legacy rows without metadata id', async () => {
    await outboxRepository.enqueue(db, {
      eventId: 'legacy-evt',
      eventType: 'entry.created',
      payload: { event: 'entry.created', metadata: { syncChannel: 'global' } },
      tenantScope: 'global',
    })
    const sentBodies: WebhookQueueMessage[] = []
    const queue = {
      sendBatch: vi.fn(async (batch: Array<{ body: WebhookQueueMessage }>) => {
        sentBodies.push(...batch.map((m) => m.body))
      }),
    }
    await relayOutbox(db, queue as never, async (event) => [
      {
        webhookId: 'w1',
        eventPayload: event,
        webhookUrl: 'https://example.com/hook',
        maxRetries: 5,
        timeout: 30,
        tenantId: 'global',
      },
    ])
    expect(sentBodies[0]!.eventPayload.id).toBe('legacy-evt')
  })
})