/**
 * Regression tests for outbound delivery authorization and idempotency.
 *
 * W1 (send path): a stored webhook row carrying a reserved signing header must
 * never override the HMAC the consumer computes. queue-consumer.ts merged
 * `...signingHeaders` BEFORE `...message.webhookHeaders`, so the stored value
 * won.
 *
 * W2a (duplicate POST): the dedup lookup only recognised `status='delivered'`,
 * and that row is written AFTER the POST with the ack after it. Any throw or
 * eviction between the request and the row write therefore redelivers and
 * fires a second live POST. The fix claims the delivery row (`in_flight`)
 * before the request goes out, keyed on the existing UNIQUE
 * (event_id, webhook_id) with attempt accounting on the row.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { createMockEnv } from '../../../test-utils'
import { webhooks } from '../../database/schema/webhooks.schema'
import { signPayload } from '../../webhooks/webhook-delivery.service'
import type { WebhookQueueMessage } from '../../webhooks/queue-producer'

const { handleQueue } = await import(`../../webhooks/queue-consumer`)

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

const WEBHOOK_URL = 'https://example.com/webhook'
const WEBHOOK_SECRET = 'db-secret'

function webhookRow(headers: Record<string, string> | null) {
  return {
    id: 'webhook-1',
    tenantId: 'global',
    url: WEBHOOK_URL,
    secret: WEBHOOK_SECRET,
    headers,
    enabled: true,
    retryMaxRetries: 5,
    retryTimeout: 30,
  }
}

/**
 * Fake drizzle orm enforcing the real UNIQUE(event_id, webhook_id) index on
 * webhook_deliveries. `failWriteStatuses` emulates a worker being evicted /
 * D1 rejecting the write of a specific delivery status.
 */
function createFakeDb(headers: Record<string, string> | null = null) {
  const deliveries: Record<string, unknown>[] = []
  const insertValues: Record<string, unknown>[] = []
  const failWriteStatuses = new Set<string>()

  const db = {
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockImplementation((table: unknown) => {
        const chain: Record<string, unknown> = {}
        chain.where = vi.fn().mockReturnValue(chain)
        chain.limit = vi.fn().mockReturnValue(chain)
        chain.all = vi.fn().mockImplementation(async () => {
          if (table === webhooks) return [webhookRow(headers)]
          return deliveries.map((d) => ({ ...d }))
        })
        return chain
      }),
    })),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockImplementation(async (v: Record<string, unknown>) => {
        insertValues.push(v)
        if (failWriteStatuses.has(String(v.status))) {
          throw new Error('D1 write failed: worker evicted before commit')
        }
        if (deliveries.some((d) => d.eventId === v.eventId && d.webhookId === v.webhookId)) {
          throw new Error('UNIQUE constraint failed: webhook_deliveries.event_id, webhook_id')
        }
        deliveries.push(v)
      }),
    })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockImplementation((patch: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation(async () => {
          if (failWriteStatuses.has(String(patch.status))) {
            throw new Error('D1 write failed: worker evicted before commit')
          }
          if (deliveries[0]) Object.assign(deliveries[0], patch)
          return { meta: { changes: 1 } }
        }),
      })),
    })),
  }

  return { db, deliveries, insertValues, failWriteStatuses }
}

function buildMessage(eventId: string): WebhookQueueMessage {
  return {
    webhookId: 'webhook-1',
    eventPayload: {
      id: eventId,
      event: 'entry.created',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    },
    webhookUrl: WEBHOOK_URL,
    webhookSecret: WEBHOOK_SECRET,
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
  }
}

function queueMessage(body: WebhookQueueMessage, attempts = 1) {
  return {
    id: `msg-${body.eventPayload.id}-${attempts}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

function createBatch(messages: ReturnType<typeof queueMessage>[]) {
  return {
    messages,
    queue: 'edgecms-webhook-queue',
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<WebhookQueueMessage>
}

describe('W1 signing headers are authoritative on the send path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))
  })

  it('a stored x-edgecms-signature header cannot replace the real HMAC', async () => {
    const forged = 'sha256=' + 'a'.repeat(64)
    const fake = createFakeDb({ 'x-edgecms-signature': forged })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    await handleQueue(createBatch([queueMessage(buildMessage('event-forge-1'))]), createMockEnv())

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const headers = mockFetch.mock.calls[0]![1].headers as Record<string, string>
    const expected = (await signPayload(WEBHOOK_SECRET, buildMessage('event-forge-1').eventPayload))[
      'x-edgecms-signature'
    ]

    const signatureKeys = Object.keys(headers).filter(
      (k) => k.toLowerCase() === 'x-edgecms-signature'
    )
    expect(signatureKeys).toHaveLength(1)
    expect(headers[signatureKeys[0]!]).toBe(expected)
    expect(JSON.stringify(headers)).not.toContain(forged)
  })

  it('a mixed-case reserved header is stripped, not sent alongside the signature', async () => {
    const forged = 'sha256=' + 'b'.repeat(64)
    const fake = createFakeDb({
      'X-EdgeCMS-Signature': forged,
      'X-WebHook-Signature': forged,
      Authorization: 'Bearer keep-me',
    })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    await handleQueue(createBatch([queueMessage(buildMessage('event-forge-2'))]), createMockEnv())

    const headers = mockFetch.mock.calls[0]![1].headers as Record<string, string>
    const edgeKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'x-edgecms-signature')
    const hookKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'x-webhook-signature')
    expect(edgeKeys).toHaveLength(1)
    expect(hookKeys).toHaveLength(1)
    expect(headers[hookKeys[0]!]).toBe(headers[edgeKeys[0]!])
    expect(headers[hookKeys[0]!]).toBe(headers[edgeKeys[0]!])
    expect(edgeKeys[0]).toBe('x-edgecms-signature')
    expect(JSON.stringify(headers)).not.toContain(forged)
    expect(headers.Authorization).toBe('Bearer keep-me')
  })
})

describe('W2a in-flight deliveries are claimed before the POST', () => {
  let mockEnv: Env

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))
    mockEnv = createMockEnv()
  })

  it('a redelivery after a lost result write does not fire a second POST', async () => {
    const fake = createFakeDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    // Attempt 1: POST succeeds, the 'delivered' write throws (eviction).
    // Contract changed 2026-12-14: the receiver already has the event, so
    // the consumer acks (log+metric on the ledger gap) instead of throwing
    // into the retry gate — retrying redelivers a duplicate POST after
    // lease expiry and can eventually dead-letter a delivered webhook.
    fake.failWriteStatuses.add('delivered')
    const first = queueMessage(buildMessage('event-inflight-1'), 1)
    await handleQueue(createBatch([first]), mockEnv)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(first.retry).not.toHaveBeenCalled()
    expect(first.ack).toHaveBeenCalledTimes(1)

    // The claim row survived the lost result write.
    expect(fake.deliveries).toHaveLength(1)
    expect(fake.deliveries[0]).toMatchObject({
      eventId: 'event-inflight-1',
      webhookId: 'webhook-1',
      status: 'in_flight',
    })

    // Attempt 2 (redelivery of the same message body): must NOT re-POST.
    fake.failWriteStatuses.clear()
    const second = queueMessage(buildMessage('event-inflight-1'), 2)
    await handleQueue(createBatch([second]), mockEnv)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(second.ack).not.toHaveBeenCalled()
    expect(second.retry).toHaveBeenCalledTimes(1)
    expect(fake.deliveries).toHaveLength(1)
  })

  it('two copies of the same event in ONE batch claim once: a single POST', async () => {
    const fake = createFakeDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    const a = queueMessage(buildMessage('event-twin-1'), 1)
    const b = queueMessage(buildMessage('event-twin-1'), 1)
    await handleQueue(createBatch([a, b]), mockEnv)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(fake.deliveries).toHaveLength(1)
    // The loser of the UNIQUE claim defers instead of re-POSTing.
    expect([a.ack.mock.calls.length, b.ack.mock.calls.length].filter((n) => n > 0)).toHaveLength(1)
    expect([a.retry.mock.calls.length, b.retry.mock.calls.length].filter((n) => n > 0)).toHaveLength(1)
  })

  it('an already delivered (event, webhook) pair acks without a POST', async () => {
    const fake = createFakeDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    await handleQueue(createBatch([queueMessage(buildMessage('event-done-1'), 1)]), mockEnv)
    expect(fake.deliveries[0]).toMatchObject({ status: 'delivered' })

    const again = queueMessage(buildMessage('event-done-1'), 2)
    await handleQueue(createBatch([again]), mockEnv)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(again.ack).toHaveBeenCalledTimes(1)
    expect(again.retry).not.toHaveBeenCalled()
  })

  it('an expired in_flight claim is reclaimed so a crashed worker cannot wedge a delivery', async () => {
    const fake = createFakeDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)

    const stale = new Date(Date.now() - 10 * 60_000).toISOString()
    fake.deliveries.push({
      id: 'seed',
      webhookId: 'webhook-1',
      eventId: 'event-stale-1',
      eventType: 'entry.created',
      payload: {},
      status: 'in_flight',
      attempts: 1,
      lastAttemptAt: stale,
      nextRetryAt: null,
      responseStatus: 0,
      responseBody: '',
      createdAt: stale,
    })

    const msg = queueMessage(buildMessage('event-stale-1'), 2)
    await handleQueue(createBatch([msg]), mockEnv)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(fake.deliveries).toHaveLength(1)
    expect(fake.deliveries[0]).toMatchObject({ status: 'delivered' })
  })

  it('a failed attempt still records a retryable row and backs off', async () => {
    const fake = createFakeDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(fake.db)
    mockFetch.mockResolvedValue(new Response('Internal Server Error', { status: 500 }))

    const msg = queueMessage(buildMessage('event-fail-1'), 1)
    await handleQueue(createBatch([msg]), mockEnv)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) })
    const claimBeforeSendRetryDelay = (msg.retry as unknown as { mock: { calls: Array<Array<{ delaySeconds: number }>> } }).mock.calls[0]?.[0]?.delaySeconds
    expect(claimBeforeSendRetryDelay).toBeGreaterThanOrEqual(8)
    expect(claimBeforeSendRetryDelay).toBeLessThanOrEqual(12)
    expect(msg.ack).not.toHaveBeenCalled()
    expect(fake.deliveries).toHaveLength(1)
    expect(fake.deliveries[0]).toMatchObject({ status: 'pending', attempts: 1 })
    expect(fake.deliveries[0]?.nextRetryAt).toBeTruthy()
  })
})
