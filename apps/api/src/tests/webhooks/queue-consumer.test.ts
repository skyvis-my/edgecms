
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { createMockEnv } from '../../../test-utils'

const { handleQueue } = (await import(`../../webhooks/queue-consumer`)) as any

import type { WebhookQueueMessage } from '../../webhooks/queue-producer'
import type { EventType, WebhookEvent } from '../../webhooks/event-bus'

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

type MockWebhookRow = {
  id: string
  tenantId: string
  url?: string
  secret?: string
  headers?: Record<string, string> | null
  enabled?: boolean
  retryMaxRetries?: number
  retryTimeout?: number
}

function buildEvent(overrides?: Partial<WebhookEvent>): WebhookEvent {
  return {
    id: 'event-1',
    event: 'entry.created',
    timestamp: '2025-01-01T00:00:00.000Z',
    data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    ...overrides,
  }
}

function buildBatchEvent(eventId: string, event: EventType = 'entry.created'): WebhookEvent {
  return buildEvent({
    id: eventId,
    event,
    timestamp: '',
    data: { after: {}, metadata: { syncChannel: 'global' } },
  })
}

function buildMessage(overrides?: Partial<WebhookQueueMessage>): WebhookQueueMessage {
  return {
    webhookId: 'webhook-1',
    eventPayload: buildEvent(),
    webhookUrl: 'https://example.com/webhook',
    webhookSecret: 'test-secret',
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
    ...overrides,
  }
}

function queueMessage(body: WebhookQueueMessage, opts?: { id?: string; attempts?: number }) {
  return {
    id: opts?.id ?? 'msg-1',
    timestamp: new Date(),
    body,
    attempts: opts?.attempts ?? 0,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

type MockQueueMessage = ReturnType<typeof queueMessage>

function firstFetchHeaders(): Record<string, string> {
  const call = mockFetch.mock.calls[0]
  if (!call) {
    throw new Error('Expected fetch to be called')
  }
  return (call[1] as { headers: Record<string, string> }).headers
}

function retryDelaySeconds(message: MockQueueMessage): number {
  const call = message.retry.mock.calls[0]
  if (!call) {
    throw new Error('Expected retry to be called')
  }
  return (call[0] as { delaySeconds: number }).delaySeconds
}

function expectAckedWithoutRetry(message: MockQueueMessage) {
  expect(message.ack).toHaveBeenCalledTimes(1)
  expect(message.retry).not.toHaveBeenCalled()
}

function expectRetriedWithoutAck(message: MockQueueMessage) {
  expect(message.retry).toHaveBeenCalledTimes(1)
  expect(message.ack).not.toHaveBeenCalled()
}

function expectRequeuedWithBackoff(message: MockQueueMessage) {
  expect(message.retry).toHaveBeenCalledWith(
    expect.objectContaining({ delaySeconds: expect.any(Number) })
  )
}

describe('handleQueue', () => {
  let mockEnv: Env
  let mockOrm: ReturnType<typeof createMockDrizzleDb>

  async function consume(...messages: MockQueueMessage[]) {
    await handleQueue(createMessageBatch(messages), mockEnv)
  }

  function useWebhookRow(row: MockWebhookRow) {
    mockOrm = createMockDrizzleDb({ webhookRows: [row] })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockEnv = createMockEnv()
    mockOrm = createMockDrizzleDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
  })

  afterEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
  })

  it('delivers webhook successfully and records delivery', async () => {
    mockFetch.mockResolvedValue(
      new Response('OK', {
        status: 200,
        statusText: 'OK',
      })
    )

    const message = buildMessage({
      webhookHeaders: { 'X-Custom': 'value' },
      eventPayload: buildEvent({
        data: { after: { id: 'entry-1', title: 'Test Entry' }, metadata: { syncChannel: 'global' } },
      }),
    })
    const mockMessage = queueMessage(message)

    await consume(mockMessage)

    expect(mockFetch).toHaveBeenCalledWith(
      'https://example.com/webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'User-Agent': 'EdgeCMS-Webhooks/1.0',
          'x-edgecms-signature': expect.stringMatching(/^sha256=[a-f0-9]{64}$/),
          'x-webhook-signature': expect.stringMatching(/^sha256=[a-f0-9]{64}$/),
        }),
        body: JSON.stringify(message.eventPayload),
      })
    )

    expectAckedWithoutRetry(mockMessage)
  })

  it('dry-run revalidation delivery records signed payload without outbound fetch', async () => {
    const message = buildMessage({
      webhookUrl: 'https://example.com/revalidate',
      dryRun: true,
      eventPayload: buildEvent({
        id: 'event-revalidate-1',
        event: 'entry.published',
        data: {
          after: { id: 'entry-1', slug: 'hello-world' },
          metadata: {
            syncChannel: 'global',
            revalidate: {
              paths: ['/blog/hello-world'],
              tags: ['collection:posts', 'entry:entry-1', 'locale:en'],
            },
          },
        },
      }),
    })
    const mockMessage = queueMessage(message, { id: 'msg-dry-run' })

    await consume(mockMessage)

    expect(mockFetch).not.toHaveBeenCalled()
    expectAckedWithoutRetry(mockMessage)
    expect(mockOrm.insertValues[0]).toMatchObject({
      webhookId: 'webhook-1',
      eventId: 'event-revalidate-1',
      eventType: 'entry.published',
      status: 'delivered',
      attempts: 1,
      responseStatus: 204,
      responseBody: 'Dry-run delivery: signed payload validated without outbound fetch.',
    })
    expect(mockOrm.insertValues[0]?.payload).toMatchObject(message.eventPayload)
  })

  it('generates valid HMAC-SHA256 signature', async () => {
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(buildMessage())
    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    const headers = firstFetchHeaders()
    const signature = headers['x-edgecms-signature']

    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/)
    expect(headers['x-webhook-signature']).toBe(signature)

    mockFetch.mockClear()
    await handleQueue(batch, mockEnv)
    expect(signature).toBe(firstFetchHeaders()['x-edgecms-signature'])
  })

  it('retries on delivery failure with exponential backoff', async () => {
    mockFetch.mockResolvedValue(
      new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      })
    )

    const mockMessage = queueMessage(buildMessage(), { attempts: 1 /* 2nd attempt (< budget 3) */ })

    await consume(mockMessage)

    expectRetriedWithoutAck(mockMessage)
  })

  it('marks as failed after max retries exhausted', async () => {
    mockFetch.mockResolvedValue(
      new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      })
    )

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const mockMessage = queueMessage(buildMessage(), {
      attempts: 4 /* 5th attempt (last one) */,
    })

    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(consoleErrorSpy).toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
  })

  it('handles network errors', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'))

    const mockMessage = queueMessage(buildMessage())

    await consume(mockMessage)

    expectRetriedWithoutAck(mockMessage)
  })

  it('handles timeout by aborting request', async () => {
    mockFetch.mockRejectedValue(new Error('The operation was aborted'))

    const mockMessage = queueMessage(buildMessage({ timeout: 1 }))

    await consume(mockMessage)

    expect(mockMessage.retry).toHaveBeenCalledTimes(1)
  })

  it('processes multiple messages in batch', async () => {
    mockFetch.mockImplementation(() => Promise.resolve(new Response('OK', { status: 200 })))

    const mockMessage1 = queueMessage(
      buildMessage({ webhookUrl: 'https://example.com/webhook1', webhookSecret: 'secret-1' })
    )
    const mockMessage2 = queueMessage(
      buildMessage({
        webhookId: 'webhook-2',
        webhookUrl: 'https://example.com/webhook2',
        webhookSecret: 'secret-2',
        eventPayload: buildEvent({
          id: 'event-2',
          event: 'entry.updated',
          timestamp: '2025-01-01T00:00:01.000Z',
          data: { after: { id: 'entry-2' }, metadata: { syncChannel: 'global' } },
        }),
      }),
      { id: 'msg-2' }
    )

    await consume(mockMessage1, mockMessage2)

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockMessage1.ack).toHaveBeenCalledTimes(1)
    const message2Processed =
      mockMessage2.ack.mock.calls.length + mockMessage2.retry.mock.calls.length
    expect(message2Processed).toBeGreaterThan(0)
  })

  it('includes custom headers in request', async () => {
    useWebhookRow({
      id: 'webhook-1',
      tenantId: 'global',
      headers: {
        'X-Custom-Header': 'custom-value',
        Authorization: 'Bearer token123',
      },
    })
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(
      buildMessage({ webhookHeaders: { 'X-From-Queue': 'ignored' } })
    )

    await consume(mockMessage)

    const headers = firstFetchHeaders()
    expect(headers['X-Custom-Header']).toBe('custom-value')
    expect(headers.Authorization).toBe('Bearer token123')
  })

  it('uses the latest webhook config from the database instead of queued payload fields', async () => {
    useWebhookRow({
      id: 'webhook-1',
      tenantId: 'global',
      url: 'https://db.example.com/webhook',
      secret: 'db-secret',
      headers: { 'X-From-Db': 'true' },
      enabled: true,
      retryMaxRetries: 5,
      retryTimeout: 30,
    })
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(
      buildMessage({
        webhookUrl: 'https://queued.example.com/webhook',
        webhookSecret: 'queued-secret',
        webhookHeaders: { 'X-From-Queue': 'true' },
      }),
      { id: 'msg-db-source' }
    )

    await consume(mockMessage)

    expect(mockFetch).toHaveBeenCalledWith(
      'https://db.example.com/webhook',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-From-Db': 'true',
        }),
      })
    )
    expectAckedWithoutRetry(mockMessage)
  })

  it('acks and drops delivery when webhook is disabled in database', async () => {
    useWebhookRow({
      id: 'webhook-1',
      tenantId: 'global',
      url: 'https://db.example.com/webhook',
      secret: 'db-secret',
      headers: null,
      enabled: false,
      retryMaxRetries: 5,
      retryTimeout: 30,
    })
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(
      buildMessage({
        webhookUrl: 'https://queued.example.com/webhook',
        webhookSecret: 'queued-secret',
        eventPayload: buildEvent({ id: 'event-disabled-1' }),
      }),
      { id: 'msg-disabled-1' }
    )

    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('processing-error retry carries a jittered delay below the budget (ticket 4b)', async () => {
    const insertChain = {
      values: vi.fn().mockRejectedValue(new Error('Database error')),
    }
    mockOrm.insert.mockReturnValue(insertChain)
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(buildMessage(), { attempts: 1 })
    await consume(mockMessage)

    expect(mockMessage.ack).not.toHaveBeenCalled()
    expect(retryDelaySeconds(mockMessage)).toBeGreaterThanOrEqual(1)
  })

  it('processing error at the code-side budget persists a failed row before acking (ticket 4b)', async () => {
    let insertCalls = 0
    mockOrm.insert.mockImplementation(() => ({
      values: vi.fn(async (value: Record<string, unknown>) => {
        insertCalls += 1
        if (insertCalls === 1) throw new Error('Database error')
        mockOrm.insertValues.push(value)
      }),
    }))
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(buildMessage(), { attempts: 5 })
    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(mockOrm.insertValues[0]).toMatchObject({ status: 'failed', attempts: 5, responseStatus: 0 })
  })

  it('processing error at the budget with the terminal write also failing neither retries nor acks (ticket 4b)', async () => {
    const insertChain = {
      values: vi.fn().mockRejectedValue(new Error('Database error')),
    }
    mockOrm.insert.mockReturnValue(insertChain)
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(buildMessage(), { attempts: 5 })
    await consume(mockMessage)

    // retry() would strand the payload in the unconsumed DLQ and ack() would
    // certify a ledger row that does not exist: the loss is logged instead.
    expect(mockMessage.retry).not.toHaveBeenCalled()
    expect(mockMessage.ack).not.toHaveBeenCalled()
  })

  it('handles unexpected errors during processing', async () => {
    const insertChain = {
      values: vi.fn().mockRejectedValue(new Error('Database error')),
    }
    mockOrm.insert.mockReturnValue(insertChain)
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(buildMessage())

    await consume(mockMessage)

    expect(consoleErrorSpy).toHaveBeenCalled()
    expect(mockMessage.retry).toHaveBeenCalledTimes(1)

    consoleErrorSpy.mockRestore()
  })

  it('aborts a slow-drip response body at the delivery timeout instead of holding the slot (W4-07)', async () => {
    useWebhookRow({ id: 'webhook-1', tenantId: 'global', retryTimeout: 5 })
    mockFetch.mockImplementation(async (_url: unknown, init?: { signal?: AbortSignal }) => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          controller.enqueue(new TextEncoder().encode('partial'))
        },
      })
      init?.signal?.addEventListener('abort', () => {
        try {
          streamController?.error(new DOMException('Aborted', 'AbortError'))
        } catch {
          // stream already closed/errored
        }
      })
      return new Response(stream, { status: 200 })
    })

    const mockMessage = queueMessage(buildMessage(), { attempts: 1 })
    await consume(mockMessage)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expectRetriedWithoutAck(mockMessage)
  }, 20000)

  it('drops tenant mismatch and logs warning', async () => {
    useWebhookRow({ id: 'webhook-1', tenantId: 'global' })

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(
      buildMessage({
        tenantId: 'tenant-acme',
        eventPayload: buildEvent({
          id: 'event-tenant-1',
          event: 'entry.updated',
          data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-acme' } },
        }),
      }),
      { id: 'msg-tenant-mismatch' }
    )

    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(mockFetch).not.toHaveBeenCalled()
    {
      const entry = consoleWarnSpy.mock.calls
        .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
        .find((e: any) => e?.message === 'webhook_delivery_scope_mismatch_dropped')
      expect(entry).toMatchObject({
        webhookId: 'webhook-1',
        eventId: 'event-tenant-1',
        resolvedEventScope: 'tenant-acme',
      })
    }

    consoleWarnSpy.mockRestore()
  })

  it('delivers when webhook tenant scope still matches event scope', async () => {
    useWebhookRow({ id: 'webhook-1', tenantId: 'tenant-acme' })
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const mockMessage = queueMessage(
      buildMessage({
        tenantId: 'tenant-acme',
        eventPayload: buildEvent({
          id: 'event-tenant-2',
          event: 'entry.updated',
          data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-acme' } },
        }),
      }),
      { id: 'msg-tenant-match' }
    )

    await consume(mockMessage)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expectAckedWithoutRetry(mockMessage)
  })

  it('acks and drops message when metadata.syncChannel is missing', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const mockMessage = queueMessage(
      buildMessage({
        eventPayload: buildEvent({
          id: 'event-malformed-1',
          event: 'entry.updated',
          data: { after: { id: 'entry-1' }, metadata: {} },
        }),
      }),
      { id: 'msg-malformed-1' }
    )

    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(mockFetch).not.toHaveBeenCalled()
    {
      const entry = consoleWarnSpy.mock.calls
        .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
        .find((e: any) => e?.message === 'webhook_delivery_malformed_scope_dropped')
      expect(entry).toMatchObject({ eventId: 'event-malformed-1' })
    }
    consoleWarnSpy.mockRestore()
  })

  it('acks and drops message when metadata.syncChannel is blank', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const mockMessage = queueMessage(
      buildMessage({
        eventPayload: buildEvent({
          id: 'event-malformed-2',
          event: 'entry.updated',
          data: { after: { id: 'entry-1' }, metadata: { syncChannel: '  ' } },
        }),
      }),
      { id: 'msg-malformed-2' }
    )

    await consume(mockMessage)

    expectAckedWithoutRetry(mockMessage)
    expect(mockFetch).not.toHaveBeenCalled()
    {
      const entry = consoleWarnSpy.mock.calls
        .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
        .find((e: any) => e?.message === 'webhook_delivery_malformed_scope_dropped')
      expect(entry).toMatchObject({ eventId: 'event-malformed-2' })
    }
    consoleWarnSpy.mockRestore()
  })

  describe('dead-letter retry logic', () => {
    it('retries failed delivery with exponential backoff delay calculation when attempts < maxRetries', async () => {
      mockFetch.mockResolvedValue(new Response('Server Error', { status: 500 }))

      const message = buildMessage({
        eventPayload: buildEvent({
          id: 'event-retry-1',
          event: 'entry.published',
          timestamp: '2026-01-01T00:00:00.000Z',
        }),
      })

      const mockMessage1 = queueMessage(message, { id: 'msg-retry-1' })
      await consume(mockMessage1)
      expectRequeuedWithBackoff(mockMessage1)
      const d1 = retryDelaySeconds(mockMessage1)
      expect(d1).toBeGreaterThanOrEqual(5)
      expect(d1).toBeLessThanOrEqual(10)
      expect(mockMessage1.ack).not.toHaveBeenCalled()

      const mockMessage2 = queueMessage(message, { id: 'msg-retry-2', attempts: 1 })
      await consume(mockMessage2)
      expectRequeuedWithBackoff(mockMessage2)
      const d2 = retryDelaySeconds(mockMessage2)
      expect(d2).toBeGreaterThanOrEqual(5)
      expect(d2).toBeLessThanOrEqual(20)

      // attempts:2 => currentAttempt 3 exhausts the budget of 3 and
      // dead-letters instead of requeueing (former 3rd backoff leg).
      const mockMessage3 = queueMessage(message, { id: 'msg-retry-3', attempts: 2 })
      await consume(mockMessage3)
      expectAckedWithoutRetry(mockMessage3)
    })

    it('exhausts retries and commits dead-letter terminal failure with msg.ack() when attempts >= maxRetries', async () => {
      mockFetch.mockResolvedValue(new Response('Permanent Error', { status: 500 }))

      const mockMessage = queueMessage(
        buildMessage({
          eventPayload: buildEvent({
            id: 'event-dead-letter-1',
            event: 'entry.deleted',
            timestamp: '2026-01-01T00:00:00.000Z',
          }),
        }),
        { id: 'msg-dead-1', attempts: 4 /* currentAttempt becomes 5 (>= maxRetries) */ }
      )

      await consume(mockMessage)

      expectAckedWithoutRetry(mockMessage)

      const failedDelivery = mockOrm.insertValues.find(
        (v) => v.eventId === 'event-dead-letter-1'
      )
      expect(failedDelivery).toBeDefined()
      expect(failedDelivery?.status).toBe('failed')
      expect(failedDelivery?.nextRetryAt).toBeNull()
      expect(failedDelivery?.attempts).toBe(5)
    })

    it('re-enqueues message with msg.retry() on unexpected uncaught runtime exception', async () => {
      mockFetch.mockImplementation(() => {
        throw new Error('Fatal socket segmentation fault')
      })

      const mockMessage = queueMessage(
        buildMessage({
          eventPayload: buildEvent({
            id: 'event-err-1',
            timestamp: '2026-01-01T00:00:00.000Z',
          }),
        }),
        { id: 'msg-err-1', attempts: 1 }
      )

      await consume(mockMessage)

      expectRetriedWithoutAck(mockMessage)
    })

    it('handles destination rejected by destination policy as dead-letter terminal failure', async () => {
      useWebhookRow({
        id: 'webhook-blocked',
        tenantId: 'global',
        url: 'http://169.254.169.254/metadata',
      })

      const mockMessage = queueMessage(
        buildMessage({
          webhookId: 'webhook-blocked',
          webhookUrl: 'http://169.254.169.254/metadata',
          eventPayload: buildEvent({
            id: 'event-blocked-1',
            timestamp: '2026-01-01T00:00:00.000Z',
          }),
        }),
        { id: 'msg-blocked-1' }
      )

      await consume(mockMessage)

      expectAckedWithoutRetry(mockMessage)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('processes batch containing mixed outcomes: success, retry with backoff, and dead-letter failure', async () => {
      mockFetch.mockImplementation(async (_url, init) => {
        const bodyStr = String(init?.body ?? '')
        if (bodyStr.includes('"ev-1"')) {
          return new Response('OK', { status: 200 })
        }
        return new Response('Error', { status: 500 })
      })

      const msgSuccess = queueMessage(
        buildMessage({
          webhookUrl: 'https://example.com/success',
          webhookSecret: 'secret',
          eventPayload: buildBatchEvent('ev-1'),
        }),
        { id: 'batch-success' }
      )

      const msgRetry = queueMessage(
        buildMessage({
          webhookUrl: 'https://example.com/fail',
          webhookSecret: 'secret',
          eventPayload: buildBatchEvent('ev-2', 'entry.updated'),
        }),
        { id: 'batch-retry', attempts: 1 /* currentAttempt = 2 < 5 */ }
      )

      const msgDeadLetter = queueMessage(
        buildMessage({
          webhookUrl: 'https://example.com/fail',
          webhookSecret: 'secret',
          eventPayload: buildBatchEvent('ev-3', 'entry.deleted'),
        }),
        { id: 'batch-dead', attempts: 4 /* currentAttempt = 5 >= 5 */ }
      )

      await consume(msgSuccess, msgRetry, msgDeadLetter)

      expectAckedWithoutRetry(msgSuccess)

      expectRequeuedWithBackoff(msgRetry)
      const mixedDelay = retryDelaySeconds(msgRetry)
      expect(mixedDelay).toBeGreaterThanOrEqual(5)
      expect(mixedDelay).toBeLessThanOrEqual(20)
      expect(msgRetry.ack).not.toHaveBeenCalled()

      expectAckedWithoutRetry(msgDeadLetter)
    })

    it('deduplicates webhook config queries across multiple messages in a batch', async () => {
      mockFetch.mockImplementation(() => Promise.resolve(new Response('OK', { status: 200 })))

      const sharedWebhook: Partial<WebhookQueueMessage> = {
        webhookId: 'webhook-shared',
        webhookUrl: 'https://example.com/shared',
        webhookSecret: 'secret',
      }
      const msg1 = queueMessage(
        buildMessage({ ...sharedWebhook, eventPayload: buildBatchEvent('ev-shared-1') }),
        { id: 'msg-batch-1' }
      )
      const msg2 = queueMessage(
        buildMessage({
          ...sharedWebhook,
          eventPayload: buildBatchEvent('ev-shared-2', 'entry.updated'),
        }),
        { id: 'msg-batch-2' }
      )

      await consume(msg1, msg2)

      expect(msg1.ack).toHaveBeenCalledTimes(1)
      expect(msg2.ack).toHaveBeenCalledTimes(1)
      expect(mockOrm.select).toHaveBeenCalledTimes(2)
    })

    it('deduplicates both webhook and idempotency queries when messages share event and webhook', async () => {
      mockFetch.mockImplementation(() => Promise.resolve(new Response('OK', { status: 200 })))

      const dupBody = buildMessage({
        webhookId: 'webhook-dup',
        webhookUrl: 'https://example.com/dup',
        webhookSecret: 'secret',
        eventPayload: buildBatchEvent('ev-same-1'),
      })
      const msg1 = queueMessage(dupBody, { id: 'msg-dup-1' })
      const msg2 = queueMessage(dupBody, { id: 'msg-dup-2' })

      await consume(msg1, msg2)

      expect(msg1.ack).toHaveBeenCalledTimes(1)
      expect(msg2.ack).toHaveBeenCalledTimes(1)
      expect(mockOrm.select).toHaveBeenCalledTimes(2)
    })

    it('caches delivery state in memory on failure to avoid re-querying D1', async () => {
      mockFetch.mockImplementation(() => Promise.resolve(new Response('Error', { status: 500 })))

      const cachedBody = buildMessage({
        webhookId: 'webhook-fail',
        webhookUrl: 'https://example.com/fail',
        webhookSecret: 'secret',
        eventPayload: buildBatchEvent('ev-fail-1'),
      })
      const msg1 = queueMessage(cachedBody, { id: 'msg-fail-1' })
      const msg2 = queueMessage(cachedBody, { id: 'msg-fail-2' })

      await consume(msg1, msg2)

      expect(mockOrm.select).toHaveBeenCalledTimes(2)
    })
  })
})



function createMockDrizzleDb(opts?: { webhookRows?: MockWebhookRow[] }) {
  const insertValues: Record<string, unknown>[] = []
  const setCalls: Record<string, unknown>[] = []
  const webhookRows = (opts?.webhookRows ?? [{ id: 'webhook-1', tenantId: 'global' }]).map((row) => ({
    id: row.id,
    tenantId: row.tenantId,
    url: row.url ?? 'https://example.com/webhook',
    secret: row.secret ?? 'test-secret',
    headers: row.headers ?? null,
    enabled: row.enabled ?? true,
    retryMaxRetries: row.retryMaxRetries ?? 5,
    retryTimeout: row.retryTimeout ?? 30,
  }))
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: vi.fn().mockResolvedValue(webhookRows),
  }

  return {
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn((value: Record<string, unknown>) => {
        insertValues.push(value)
        return Promise.resolve(undefined)
      }),
    })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn((v: Record<string, unknown>) => {
        setCalls.push(v)
        const target = insertValues.find(
          (row) => row.eventId === v.eventId && row.webhookId === v.webhookId
        )
        if (target) Object.assign(target, v)
        return { where: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) }
      }),
    })),
    insertValues,
    setCalls,
  }
}

function createMessageBatch(
  messages: Message<WebhookQueueMessage>[]
): MessageBatch<WebhookQueueMessage> {
  return {
    messages,
    queue: 'edgecms-webhook-queue',
    metadata: {
      metrics: {
        backlogCount: 0,
        backlogBytes: 0,
      },
    },
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  }
}
