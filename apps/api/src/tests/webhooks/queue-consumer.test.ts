/**
 * Unit tests for webhook queue consumer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { createMockEnv } from '../../../test-utils'

const { handleQueue } = await import(`../../webhooks/queue-consumer?bypass=${Date.now()}`)

import type { WebhookQueueMessage } from '../../webhooks/queue-producer'

// Mock the global fetch function
const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

// Mock drizzle-orm/d1
vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

describe('handleQueue', () => {
  let mockEnv: Env
  let mockOrm: ReturnType<typeof createMockDrizzleDb>

  beforeEach(() => {
    mockEnv = createMockEnv()
    mockOrm = createMockDrizzleDb()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('delivers webhook successfully and records delivery', async () => {
    // Mock successful HTTP response
    mockFetch.mockResolvedValue(
      new Response('OK', {
        status: 200,
        statusText: 'OK',
      })
    )

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1', title: 'Test Entry' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      webhookHeaders: { 'X-Custom': 'value' },
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Verify fetch was called with correct parameters
    expect(mockFetch).toHaveBeenCalledWith(
      'https://example.com/webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'x-edgecms-signature': expect.stringMatching(/^sha256=[a-f0-9]{64}$/),
          'x-webhook-signature': expect.stringMatching(/^sha256=[a-f0-9]{64}$/),
          'X-Custom': 'value',
        }),
        body: JSON.stringify(message.eventPayload),
      })
    )

    // Verify message was acknowledged
    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()
  })

  it('generates valid HMAC-SHA256 signature', async () => {
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Extract the signature from the fetch call
    const fetchCall = mockFetch.mock.calls[0]
    expect(fetchCall).toBeDefined()
    if (!fetchCall) {
      throw new Error('Expected fetch to be called at least once')
    }
    const headers = fetchCall[1].headers
    const signature = headers['x-edgecms-signature']

    // Verify signature format
    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/)
    expect(headers['x-webhook-signature']).toBe(signature)

    // Verify signature is deterministic (same input = same signature)
    mockFetch.mockClear()
    await handleQueue(batch, mockEnv)
    const secondFetchCall = mockFetch.mock.calls[0]
    expect(secondFetchCall).toBeDefined()
    if (!secondFetchCall) {
      throw new Error('Expected fetch to be called a second time')
    }
    const secondSignature = secondFetchCall[1].headers['x-edgecms-signature']
    expect(signature).toBe(secondSignature)
  })

  it('retries on delivery failure with exponential backoff', async () => {
    // Mock failed HTTP response
    mockFetch.mockResolvedValue(
      new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      })
    )

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 2, // 3rd attempt
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Verify message was retried (not acknowledged)
    expect(mockMessage.retry).toHaveBeenCalledTimes(1)
    expect(mockMessage.ack).not.toHaveBeenCalled()
  })

  it('marks as failed after max retries exhausted', async () => {
    // Mock failed HTTP response
    mockFetch.mockResolvedValue(
      new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      })
    )

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 4, // 5th attempt (last one)
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Verify message was acknowledged (removed from queue)
    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()

    // Verify error was logged
    expect(consoleErrorSpy).toHaveBeenCalled()

    consoleErrorSpy.mockRestore()
  })

  it('handles network errors', async () => {
    // Mock fetch error (network failure)
    mockFetch.mockRejectedValue(new Error('Network error'))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Verify message was retried
    expect(mockMessage.retry).toHaveBeenCalledTimes(1)
    expect(mockMessage.ack).not.toHaveBeenCalled()
  })

  it('handles timeout by aborting request', async () => {
    // Mock fetch to reject with abort error (simulates timeout)
    mockFetch.mockRejectedValue(new Error('The operation was aborted'))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 1, // 1 second timeout
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    // This should timeout and retry
    await handleQueue(batch, mockEnv)

    // Verify message was retried (timeout treated as failure)
    expect(mockMessage.retry).toHaveBeenCalledTimes(1)
  })

  it('processes multiple messages in batch', async () => {
    // Mock successful HTTP response for both requests
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const message1: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook1',
      webhookSecret: 'secret-1',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const message2: WebhookQueueMessage = {
      webhookId: 'webhook-2',
      eventPayload: {
        id: 'event-2',
        event: 'entry.updated',
        timestamp: '2025-01-01T00:00:01.000Z',
        data: { after: { id: 'entry-2' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook2',
      webhookSecret: 'secret-2',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage1 = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message1,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const mockMessage2 = {
      id: 'msg-2',
      timestamp: new Date(),
      body: message2,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage1, mockMessage2])

    await handleQueue(batch, mockEnv)

    // Verify both webhooks were delivered
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockMessage1.ack).toHaveBeenCalledTimes(1)
    // Check if either ack or retry was called for message 2
    const message2Processed =
      mockMessage2.ack.mock.calls.length + mockMessage2.retry.mock.calls.length
    expect(message2Processed).toBeGreaterThan(0)
  })

  it('includes custom headers in request', async () => {
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      webhookHeaders: {
        'X-Custom-Header': 'custom-value',
        Authorization: 'Bearer token123',
      },
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    await handleQueue(batch, mockEnv)

    // Verify custom headers were included
    const fetchCall = mockFetch.mock.calls[0]
    expect(fetchCall).toBeDefined()
    if (!fetchCall) {
      throw new Error('Expected fetch to be called')
    }
    const headers = fetchCall[1].headers
    expect(headers['X-Custom-Header']).toBe('custom-value')
    expect(headers.Authorization).toBe('Bearer token123')
  })

  it('handles unexpected errors during processing', async () => {
    // Mock database error by rejecting the insert operation
    const insertChain = {
      values: vi.fn().mockRejectedValue(new Error('Database error')),
    }
    mockOrm.insert.mockReturnValue(insertChain)
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-1',
        event: 'entry.created',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    const batch = createMessageBatch([mockMessage])

    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    await handleQueue(batch, mockEnv)

    // Verify error was logged
    expect(consoleErrorSpy).toHaveBeenCalled()

    // Verify message was retried to prevent data loss
    expect(mockMessage.retry).toHaveBeenCalledTimes(1)

    consoleErrorSpy.mockRestore()
  })

  it('drops tenant mismatch and logs warning', async () => {
    mockOrm = createMockDrizzleDb({
      webhookRows: [{ id: 'webhook-1', tenantId: 'global' }],
    })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-tenant-1',
        event: 'entry.updated',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-acme' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'tenant-acme',
    }

    const mockMessage = {
      id: 'msg-tenant-mismatch',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await handleQueue(createMessageBatch([mockMessage]), mockEnv)

    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      'webhook_delivery_scope_mismatch_dropped',
      expect.objectContaining({
        webhookId: 'webhook-1',
        eventId: 'event-tenant-1',
        resolvedEventScope: 'tenant-acme',
      })
    )

    consoleWarnSpy.mockRestore()
  })

  it('delivers when webhook tenant scope still matches event scope', async () => {
    mockOrm = createMockDrizzleDb({
      webhookRows: [{ id: 'webhook-1', tenantId: 'tenant-acme' }],
    })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)

    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-tenant-2',
        event: 'entry.updated',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-acme' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'tenant-acme',
    }

    const mockMessage = {
      id: 'msg-tenant-match',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await handleQueue(createMessageBatch([mockMessage]), mockEnv)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()
  })

  it('acks and drops message when metadata.syncChannel is missing', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-malformed-1',
        event: 'entry.updated',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: {} },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-malformed-1',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await handleQueue(createMessageBatch([mockMessage]), mockEnv)

    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      'webhook_delivery_malformed_scope_dropped',
      expect.objectContaining({ eventId: 'event-malformed-1' })
    )
    consoleWarnSpy.mockRestore()
  })

  it('acks and drops message when metadata.syncChannel is blank', async () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const message: WebhookQueueMessage = {
      webhookId: 'webhook-1',
      eventPayload: {
        id: 'event-malformed-2',
        event: 'entry.updated',
        timestamp: '2025-01-01T00:00:00.000Z',
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: '  ' } },
      },
      webhookUrl: 'https://example.com/webhook',
      webhookSecret: 'test-secret',
      maxRetries: 5,
      timeout: 30,
      tenantId: 'global',
    }

    const mockMessage = {
      id: 'msg-malformed-2',
      timestamp: new Date(),
      body: message,
      attempts: 0,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await handleQueue(createMessageBatch([mockMessage]), mockEnv)

    expect(mockMessage.ack).toHaveBeenCalledTimes(1)
    expect(mockMessage.retry).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      'webhook_delivery_malformed_scope_dropped',
      expect.objectContaining({ eventId: 'event-malformed-2' })
    )
    consoleWarnSpy.mockRestore()
  })
})

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Creates a mock Drizzle-like DB with support for insert operations.
 * Supports the pattern: db.insert(table).values(data) -> Promise<void>
 */
function createMockDrizzleDb(opts?: { webhookRows?: Array<{ id: string; tenantId: string }> }) {
  const webhookRows = opts?.webhookRows ?? [{ id: 'webhook-1', tenantId: 'global' }]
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
  }
}

function createMessageBatch(
  messages: Message<WebhookQueueMessage>[]
): MessageBatch<WebhookQueueMessage> {
  return {
    messages,
    queue: 'edgecms-webhook-queue',
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  }
}
