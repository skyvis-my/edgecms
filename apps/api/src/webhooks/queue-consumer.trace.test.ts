/**
 * Regression tests: outbound webhook deliveries carry trace correlation
 * headers (traceparent + x-request-id + x-webhook-delivery-id) so receivers
 * can correlate a delivery — including its retries — with the originating
 * event/command. Signing and webhook-configured headers keep precedence over
 * the injected trace headers.
 *
 * Behavioral contract asserted against the ACTUAL header strings on the
 * captured fetch:
 * - x-request-id equals the stable correlationId from the queue message and
 *   is IDENTICAL across attempts of the same delivery (msg.retry() redelivers
 *   the same body).
 * - traceparent trace id derives from the same correlationId (stable across
 *   attempts); the span id is fresh per attempt.
 * - x-webhook-delivery-id is a per-attempt id, distinct from the stable one.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { TRACEPARENT_REGEX } from '@/observability/tracing'
import type { WebhookQueueMessage } from './queue-producer'

const { handleQueue } = await import(`./queue-consumer?bypass=${Date.now()}`)

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

const EVENT_ID = '7a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d'
const OTHER_EVENT_ID = '9f8e7d6c-5b4a-4321-9876-543210fedcba'

function createOrm(webhookHeaders: Record<string, string> | null = null) {
  const webhookRows = [
    {
      id: 'webhook-1',
      tenantId: 'global',
      url: 'https://example.com/webhook',
      secret: 'db-secret',
      headers: webhookHeaders,
      enabled: true,
      retryMaxRetries: 5,
      retryTimeout: 30,
    },
  ]
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: vi.fn().mockResolvedValue(webhookRows),
  }
  return {
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockResolvedValue(undefined),
    })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) }),
    })),
  }
}

function createBatch(overrides: Partial<WebhookQueueMessage> = {}, attempts = 0) {
  const message: WebhookQueueMessage = {
    webhookId: 'webhook-1',
    eventPayload: {
      id: EVENT_ID,
      event: 'entry.created',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    },
    webhookUrl: 'https://example.com/webhook',
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
    ...overrides,
  }
  return {
    messages: [
      {
        id: 'msg-1',
        timestamp: new Date(),
        body: message,
        attempts,
        ack: vi.fn(),
        retry: vi.fn(),
      },
    ],
    queue: 'edgecms-webhook-queue',
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<WebhookQueueMessage>
}

function capturedHeaders(callIndex = 0): Record<string, string> {
  const init = mockFetch.mock.calls[callIndex]![1] as RequestInit
  return init.headers as Record<string, string>
}

describe('webhook delivery trace propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
  })

  it('injects a valid traceparent and x-request-id into the outbound fetch', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createOrm())

    await handleQueue(createBatch(), { DB: {} } as unknown as Env)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const headers = capturedHeaders()
    expect(headers['x-request-id']).toBe(EVENT_ID)
    expect(headers.traceparent).toMatch(TRACEPARENT_REGEX)
    // traceparent trace-id derives from the correlation id (same correlation).
    const traceId = headers.traceparent!.split('-')[1]!
    expect(headers['x-request-id']!.replace(/-/g, '')).toBe(traceId)
    expect(headers['x-webhook-delivery-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
  })

  it('retries of the SAME delivery keep a stable x-request-id/trace id with fresh attempt/span ids', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createOrm())

    // Simulate Cloudflare retry semantics: msg.retry() re-delivers the same
    // message body with an incremented attempts counter.
    await handleQueue(createBatch({}, 0), { DB: {} } as unknown as Env)
    await handleQueue(createBatch({}, 1), { DB: {} } as unknown as Env)

    expect(mockFetch).toHaveBeenCalledTimes(2)
    const first = capturedHeaders(0)
    const second = capturedHeaders(1)

    // Stable identity across attempts of the same delivery.
    expect(second['x-request-id']).toBe(first['x-request-id'])
    expect(second.traceparent!.split('-')[1]).toBe(first.traceparent!.split('-')[1])

    // Per-attempt identity differs: new span, new delivery attempt id.
    expect(second.traceparent!.split('-')[2]).not.toBe(first.traceparent!.split('-')[2])
    expect(second['x-webhook-delivery-id']).not.toBe(first['x-webhook-delivery-id'])
    for (const h of [first, second]) {
      expect(h.traceparent).toMatch(TRACEPARENT_REGEX)
    }
  })

  it('different deliveries (events) get different correlation ids', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createOrm())

    await handleQueue(createBatch({}, 0), { DB: {} } as unknown as Env)
    await handleQueue(
      createBatch({ eventPayload: { ...createBatch().messages[0]!.body.eventPayload, id: OTHER_EVENT_ID } }, 0),
      { DB: {} } as unknown as Env
    )

    const first = capturedHeaders(0)
    const second = capturedHeaders(1)
    expect(second['x-request-id']).toBe(OTHER_EVENT_ID)
    expect(second['x-request-id']).not.toBe(first['x-request-id'])
    expect(second.traceparent!.split('-')[1]).not.toBe(first.traceparent!.split('-')[1])
  })

  it('prefers an explicit producer-set correlationId over the event id', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createOrm())
    const requestId = '4bf92f35-77b3-4da6-a3ce-929d0e0e4736'

    await handleQueue(createBatch({ correlationId: requestId }, 0), { DB: {} } as unknown as Env)

    const headers = capturedHeaders()
    expect(headers['x-request-id']).toBe(requestId)
    expect(headers.traceparent!.split('-')[1]).toBe(requestId.replace(/-/g, ''))
  })

  it('falls back to a per-attempt id when correlation and event ids are malformed', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createOrm())
    const batch = createBatch(
      {
        correlationId: 'attacker free text!!',
        eventPayload: {
          id: 'event-1',
          event: 'entry.created',
          timestamp: '2026-01-01T00:00:00.000Z',
          data: { after: {}, metadata: { syncChannel: 'global' } },
        },
      },
      0
    )

    await handleQueue(batch, { DB: {} } as unknown as Env)

    const headers = capturedHeaders()
    expect(headers['x-request-id']).not.toBe('attacker free text!!')
    expect(headers['x-request-id']).not.toBe('event-1')
    expect(headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(headers.traceparent).toMatch(TRACEPARENT_REGEX)
    expect(headers['x-webhook-delivery-id']).toBe(headers['x-request-id'])
  })

  it('owned trace headers win over webhook-configured headers (ticket 4a)', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      createOrm({ 'x-request-id': 'custom-id' })
    )

    await handleQueue(createBatch(), { DB: {} } as unknown as Env)

    // x-request-id is an owned trace header: a configured value is stripped
    // at send (and denied at write), so receiver dedup identity can never be
    // spoofed by webhook config.
    const headers = capturedHeaders()
    expect(headers['x-request-id']).not.toBe('custom-id')
    expect(headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(headers.traceparent).toMatch(TRACEPARENT_REGEX)
  })
})
