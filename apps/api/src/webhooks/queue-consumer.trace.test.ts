/**
 * Regression tests: outbound webhook deliveries carry trace correlation
 * headers (traceparent + x-request-id) so receivers can correlate a delivery
 * with the originating trace. Signing and webhook-configured headers keep
 * precedence over the injected trace headers.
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
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    })),
  }
}

function createBatch() {
  const message: WebhookQueueMessage = {
    webhookId: 'webhook-1',
    eventPayload: {
      id: 'event-1',
      event: 'entry.created',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    },
    webhookUrl: 'https://example.com/webhook',
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
  }
  return {
    messages: [
      {
        id: 'msg-1',
        timestamp: new Date(),
        body: message,
        attempts: 0,
        ack: vi.fn(),
        retry: vi.fn(),
      },
    ],
    queue: 'edgecms-webhook-queue',
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<WebhookQueueMessage>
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
    const init = mockFetch.mock.calls[0]![1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['x-request-id']).toBeTruthy()
    expect(headers.traceparent).toMatch(TRACEPARENT_REGEX)
    // traceparent trace-id derives from the request id (same correlation).
    const traceId = headers.traceparent!.split('-')[1]!
    expect(headers['x-request-id']!.replace(/-/g, '')).toBe(traceId)
  })

  it('webhook-configured headers keep precedence over trace headers', async () => {
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      createOrm({ 'x-request-id': 'custom-id' })
    )

    await handleQueue(createBatch(), { DB: {} } as unknown as Env)

    const init = mockFetch.mock.calls[0]![1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['x-request-id']).toBe('custom-id')
    expect(headers.traceparent).toMatch(TRACEPARENT_REGEX)
  })
})