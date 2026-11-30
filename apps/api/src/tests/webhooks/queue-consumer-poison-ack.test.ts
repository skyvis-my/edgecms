/**
 * Regression tests: the poison-message dead-letter path must not ack a message
 * it failed to persist.
 *
 * When an unexpected error outlives the retry budget, the consumer writes the
 * message to dead_deliveries and only then acks. If that write fails (a D1
 * outage), acking drops the only copy of the payload with no recoverable record
 * — the same failure mode finalizeFailedDelivery already guards against with
 * `persisted ? ack : retry({ delaySeconds: 60 })`.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import type { WebhookQueueMessage } from '../../webhooks/queue-producer'

const { handleQueue } = await import(`../../webhooks/queue-consumer?bypass=${Date.now()}`)

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

/** orm whose select throws, so processing fails before any delivery attempt. */
function createFailingOrm() {
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: vi.fn().mockRejectedValue(new Error('D1 exploded')),
  }
  return {
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) }),
    })),
  }
}

/** Last attempt of the budget: attempts === QUEUE_MAX_RETRIES. */
function createPoisonMessage() {
  const message: WebhookQueueMessage = {
    webhookId: 'webhook-1',
    eventPayload: {
      id: 'event-poison-1',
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
    id: 'msg-poison',
    timestamp: new Date(),
    body: message,
    attempts: 5,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

function createBatch(messages: unknown[]) {
  return {
    messages,
    queue: 'edgecms-webhook-queue',
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<WebhookQueueMessage>
}

function envWithDeadLetterDb(run: () => Promise<unknown>): Env {
  const db = {
    prepare: vi.fn(() => ({
      bind: vi.fn(() => ({ run })),
    })),
  }
  return { DB: db } as unknown as Env
}

describe('poison message dead-letter persistence gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(createFailingOrm())
  })

  it('retries instead of acking when the dead-letter write fails', async () => {
    const msg = createPoisonMessage()
    // Two independent failure shapes: a rejected run, and a DB without prepare().
    for (const env of [
      envWithDeadLetterDb(() => Promise.reject(new Error('D1 unavailable'))),
      {} as unknown as Env,
    ]) {
      msg.ack.mockClear()
      msg.retry.mockClear()

      await handleQueue(createBatch([msg]), env)

      expect(msg.ack).not.toHaveBeenCalled()
      expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
    }
  })

  it('acks once the dead-letter row is persisted', async () => {
    const msg = createPoisonMessage()

    await handleQueue(createBatch([msg]), envWithDeadLetterDb(() => Promise.resolve({ success: true })))

    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
  })
})
