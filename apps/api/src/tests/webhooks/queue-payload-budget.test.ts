/**
 * Regression tests: the webhook queue send path is sized by MESSAGE COUNT only,
 * while Cloudflare Queues cap a message body at 256 KiB AND the whole
 * `sendBatch` request at 256 KiB.
 *
 * Consequences proven here:
 *  1. a bulk event fanned out to many subscriptions is sent as one oversized
 *     request that the queue rejects outright (no split into valid batches);
 *  2. a rejected `sendBatch` response (`{ rejected: [...] }`) is treated as
 *     success, so `relayOutbox` marks the outbox row 'sent' and the durable
 *     intent is acked while nothing was queued;
 *  3. a single message that can never fit the cap is queued-and-lost the same
 *     way instead of staying retryable.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import { eventBus } from '../../webhooks/event-bus'

const { relayOutbox } = await import(`../../webhooks/outbox-relay?bypass=${Date.now()}`)
const { initWebhookProducer } = await import(`../../webhooks/queue-producer?bypass=${Date.now()}`)
const budget = await import(`../../webhooks/queue-payload-budget?bypass=${Date.now()}`)

vi.mock('drizzle-orm/d1', () => ({ drizzle: vi.fn() }))

const QUEUE_REQUEST_CAP = 256_000
const QUEUE_MESSAGE_CAP = 128_000
/** ~8 KiB of JSON per body: 40 of them is ~320 KiB, above one request cap. */
function bigBody(seed: string): Record<string, unknown> {
  return { id: seed, blob: 'x'.repeat(8 * 1024) }
}

function messageFor(index: number) {
  return {
    webhookId: `wh-${String(index)}`,
    eventPayload: {
      id: `evt-${String(index)}`,
      event: 'entry.bulk_updated',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: bigBody(`entry-${String(index)}`), metadata: { syncChannel: 'global' } },
    },
    webhookUrl: 'https://example.com/hook',
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
  }
}

function byteLengthOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

/** Outbox mock: one claimable pending row + every status write recorded. */
function createOutboxDbMock(row: Record<string, unknown>) {
  const setValues: Record<string, unknown>[] = []
  const where = vi.fn(async () => undefined)
  const set = vi.fn((values: Record<string, unknown>) => {
    setValues.push(values)
    return { where }
  })
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    all: async () => [row],
  }
  return {
    setValues,
    db: {
      select: () => chain,
      update: () => ({ set }),
    } as never,
  }
}

function claimedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'outbox-1',
    eventId: 'evt-bulk-1',
    eventType: 'entry.bulk_updated',
    payload: {
      event: 'entry.bulk_updated',
      metadata: { syncChannel: 'global', outboxEventId: 'evt-bulk-1' },
      after: { updated: [{ id: 'e1' }] },
      before: null,
    },
    tenantScope: 'global',
    commandId: 'cmd-1',
    status: 'pending',
    attempts: 0,
    nextAttemptAt: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  eventBus.removeAllListeners()
})

describe('relayOutbox byte budget', () => {
  it('splits a fan-out that exceeds one request into multiple in-budget batches', async () => {
    const messages = Array.from({ length: 40 }, (_, i) => messageFor(i))
    // Premise: 40 messages fit the COUNT cap (100) but not the byte cap.
    expect(messages.length).toBeLessThanOrEqual(100)
    expect(byteLengthOf(messages.map((body) => ({ body })))).toBeGreaterThan(QUEUE_REQUEST_CAP)

    const sendBatch = vi.fn(async (_messages: { body: unknown }[]) => undefined)
    const { db, setValues } = createOutboxDbMock(claimedRow())
    await relayOutbox(db, { sendBatch } as never, async () => messages as never)

    expect(sendBatch).toHaveBeenCalled()
    for (const call of sendBatch.mock.calls) {
      expect(byteLengthOf(call[0])).toBeLessThanOrEqual(QUEUE_REQUEST_CAP)
    }
    expect(sendBatch.mock.calls.length).toBeGreaterThan(1)
    expect(setValues.some((v) => v.status === 'sent')).toBe(true)
  })

  it('never marks the row sent when sendBatch reports rejected payloads', async () => {
    const { db, setValues } = createOutboxDbMock(claimedRow())
    const sendBatch = vi.fn(async () => ({
      accepted: [],
      rejected: [{ body: messageFor(0), reason: 'sizeExceeded' }],
    }))
    const result = await relayOutbox(
      db,
      { sendBatch } as never,
      async () => [messageFor(0)] as never
    )

    expect(result).toEqual({ relayed: 0, pending: 1 })
    // The durable intent must stay retryable, not acked.
    expect(setValues.some((v) => v.status === 'sent')).toBe(false)
    expect(setValues.some((v) => v.status === 'pending')).toBe(true)
  })

  it('keeps the row retryable when one message can never fit the cap', async () => {
    const { db, setValues } = createOutboxDbMock(claimedRow())
    const sendBatch = vi.fn(async () => undefined)
    const oversize = {
      ...messageFor(0),
      eventPayload: {
        ...messageFor(0).eventPayload,
        data: {
          after: bigBody('huge'),
          metadata: { syncChannel: 'global' },
          blob: 'y'.repeat(300 * 1024),
        },
      },
    }
    expect(byteLengthOf(oversize)).toBeGreaterThan(QUEUE_REQUEST_CAP)

    const result = await relayOutbox(db, { sendBatch } as never, async () => [oversize] as never)

    expect(result).toEqual({ relayed: 0, pending: 1 })
    expect(sendBatch).not.toHaveBeenCalled()
    expect(setValues.some((v) => v.status === 'sent')).toBe(false)
    expect(setValues.some((v) => v.status === 'pending')).toBe(true)
  })
})

describe('live producer byte budget', () => {
  /** Fake ORM: subscription read returns `rows`, status writes are recorded. */
  function stubOrm(rows: unknown[]) {
    const setValues: Record<string, unknown>[] = []
    let capped = Number.POSITIVE_INFINITY
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      // The subscription scan is windowed with LIMIT; the fake has to model it.
      limit: (count: number) => {
        capped = count
        return chain
      },
      all: async () => rows.slice(0, capped),
    }
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
      select: () => chain,
      update: () => ({
        set: (values: Record<string, unknown>) => {
          setValues.push(values)
          return { where: vi.fn(async () => undefined) }
        },
      }),
    })
    return setValues
  }

  it('splits an oversized fan-out across in-budget sendBatch requests', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: `wh-${String(i)}`,
      tenantId: 'global',
      url: 'https://example.com/hook',
      events: ['entry.bulk_updated'],
      enabled: true,
      secret: null,
      headers: null,
      retryMaxRetries: 5,
      retryTimeout: 30,
    }))
    const setValues = stubOrm(rows)
    const queue = {
      sendBatch: vi.fn(async (_messages: { body: unknown }[]) => undefined),
    }
    initWebhookProducer(eventBus, {} as D1Database, queue as never)

    await eventBus.emit('entry.bulk_updated', {
      after: bigBody('bulk-1'),
      metadata: { syncChannel: 'global', outboxEventId: 'evt-live-1' },
    })
    await new Promise((resolve) => setTimeout(resolve, 250))

    expect(queue.sendBatch).toHaveBeenCalled()
    for (const call of queue.sendBatch.mock.calls) {
      expect(byteLengthOf(call[0])).toBeLessThanOrEqual(QUEUE_REQUEST_CAP)
    }
    // The row is only acked once every request was proven accepted.
    expect(setValues.some((v) => v.status === 'sent')).toBe(true)
  })

  it('does not ack the outbox row when the queue rejects a request', async () => {
    const rows = [
      {
        id: 'wh-1',
        tenantId: 'global',
        url: 'https://example.com/hook',
        events: ['entry.created'],
        enabled: true,
        secret: null,
        headers: null,
        retryMaxRetries: 5,
        retryTimeout: 30,
      },
    ]
    const setValues = stubOrm(rows)
    const queue = {
      sendBatch: vi.fn(async () => ({ accepted: [], rejected: [{ reason: 'sizeExceeded' }] })),
    }
    initWebhookProducer(eventBus, {} as D1Database, queue as never)

    await eventBus.emit('entry.created', {
      after: { id: 'entry-1' },
      metadata: { syncChannel: 'global', outboxEventId: 'evt-live-2' },
    })
    await new Promise((resolve) => setTimeout(resolve, 250))

    expect(queue.sendBatch).toHaveBeenCalledTimes(1)
    expect(setValues.some((v) => v.status === 'sent')).toBe(false)
  })
})

describe('budget constants', () => {
  it('keeps the message and request caps at or below the platform limit', () => {
    expect(budget.QUEUE_MESSAGE_MAX_BYTES).toBeLessThanOrEqual(QUEUE_MESSAGE_CAP)
    expect(budget.QUEUE_BATCH_MAX_BYTES).toBeLessThan(QUEUE_REQUEST_CAP)
    expect(budget.QUEUE_BATCH_MAX_MESSAGES).toBeLessThanOrEqual(100)
  })

  it('identifies messages above the individual limit before any queue request', () => {
    const oversize = 'x'.repeat(QUEUE_MESSAGE_CAP)
    const { batches, dropped } = budget.planQueueBatches([oversize])
    expect(batches).toEqual([])
    expect(dropped).toMatchObject([{ reason: 'oversize', index: 0 }])
  })
})
