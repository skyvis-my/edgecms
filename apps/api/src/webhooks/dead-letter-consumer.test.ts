/**
 * DLQ consumer: platform-routed exhausted webhook messages must land in
 * `dead_deliveries` in the shape the existing redrive API consumes, deduped
 * on the delivery identity, and acked only once the row is proven stored.
 *
 * Runs the real SQL engine (bun:sqlite via test-utils/real-d1 applying the
 * actual migrations) so tenant materialization and the PRIMARY KEY dedup
 * are behavioral, not string-matching.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { redriveDeadDeliveries } from './dead-letter.repository'
import {
  handleDeadLetterQueue,
  isDeadLetterQueueName,
} from './dead-letter-consumer'
import { QUEUE_MESSAGE_MAX_BYTES } from './queue-payload-budget'

let harness: RealD1Harness

beforeEach(async () => {
  harness = await createRealD1()
})

afterEach(() => {
  harness?.close()
})

function webhookMessage(overrides: Record<string, unknown> = {}) {
  return {
    webhookId: 'wh-1',
    eventPayload: {
      id: 'evt-1',
      event: 'entry.created',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: {
        metadata: { syncChannel: 'tenant-acme' },
        after: { id: 'entry-1', slug: 'hello', data: { title: 'Hello' } },
      },
    },
    webhookUrl: 'https://receiver.example.com/hooks',
    maxRetries: 3,
    timeout: 30,
    tenantId: 'tenant-acme',
    correlationId: 'evt-1',
    ...overrides,
  }
}

function fakeMessage(body: unknown, attempts = 6) {
  const ack = vi.fn()
  const retry = vi.fn()
  const msg = { body, attempts, ack, retry } as unknown as Message<unknown>
  return { msg, ack, retry }
}

function batchOf(messages: Message<unknown>[], queue = 'edgecms-webhook-dlq') {
  return { queue, messages } as unknown as MessageBatch<unknown>
}

function envWith(db: unknown): Env {
  return { DB: db } as unknown as Env
}

async function deadRows() {
  const result = await harness.execute(
    'SELECT id, queue, payload, error, attempts, tenant_id FROM dead_deliveries ORDER BY created_at, id'
  )
  return result.rows.map((r) => ({
    id: String(r[0]),
    queue: String(r[1]),
    payload: String(r[2]),
    error: r[3] === null ? null : String(r[3]),
    attempts: r[4] === null ? null : Number(r[4]),
    tenantId: r[5] === null ? null : String(r[5]),
  }))
}

describe('isDeadLetterQueueName', () => {
  it('recognizes every environment DLQ and rejects the webhook queues', () => {
    expect(isDeadLetterQueueName('edgecms-webhook-dlq')).toBe(true)
    expect(isDeadLetterQueueName('edgecms-webhook-dlq-staging')).toBe(true)
    expect(isDeadLetterQueueName('edgecms-webhook-dlq-production')).toBe(true)
    expect(isDeadLetterQueueName('edgecms-webhook-queue')).toBe(false)
    expect(isDeadLetterQueueName('edgecms-webhook-queue-production')).toBe(false)
    expect(isDeadLetterQueueName(undefined)).toBe(false)
    expect(isDeadLetterQueueName(null)).toBe(false)
  })
})

describe('handleDeadLetterQueue', () => {
  it('persists an exhausted message as a redrive-compatible dead_deliveries row and acks', async () => {
    const { msg, ack, retry } = fakeMessage(webhookMessage())
    await handleDeadLetterQueue(batchOf([msg]), envWith(harness.db))

    expect(ack).toHaveBeenCalledTimes(1)
    expect(retry).not.toHaveBeenCalled()
    const rows = await deadRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.queue).toBe('webhook-delivery')
    expect(rows[0]!.attempts).toBe(6)
    expect(rows[0]!.tenantId).toBe('tenant-acme')
    expect(rows[0]!.error).toContain('edgecms-webhook-dlq')
    const payload = JSON.parse(rows[0]!.payload) as {
      webhookId: string
      webhookUrl: string
      eventPayload: { id: string }
    }
    expect(payload.webhookId).toBe('wh-1')
    expect(payload.eventPayload.id).toBe('evt-1')
    expect(payload.webhookUrl).toBe('https://receiver.example.com/hooks')
  })

  it('dedups at-least-once redelivery of the same logical delivery onto one row', async () => {
    const first = fakeMessage(webhookMessage())
    const second = fakeMessage(webhookMessage())
    await handleDeadLetterQueue(batchOf([first.msg, second.msg]), envWith(harness.db))

    expect(first.ack).toHaveBeenCalledTimes(1)
    expect(second.ack).toHaveBeenCalledTimes(1)
    expect(await deadRows()).toHaveLength(1)
  })

  it('keeps distinct deliveries distinct (same event, different webhook)', async () => {
    const a = fakeMessage(webhookMessage({ webhookId: 'wh-1' }))
    const b = fakeMessage(webhookMessage({ webhookId: 'wh-2' }))
    await handleDeadLetterQueue(batchOf([a.msg, b.msg]), envWith(harness.db))
    expect(await deadRows()).toHaveLength(2)
  })

  it('retries instead of acking when the dead_deliveries write cannot be proven', async () => {
    const { msg, ack, retry } = fakeMessage(webhookMessage())
    await handleDeadLetterQueue(batchOf([msg]), envWith({} as D1Database))

    expect(ack).not.toHaveBeenCalled()
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 60 })
    expect(await deadRows()).toHaveLength(0)
  })

  it('bounds an oversized event payload with the producer truncation marker', async () => {
    const oversized = webhookMessage()
    ;(oversized.eventPayload.data.after as { data: unknown }).data = {
      blob: 'x'.repeat(150_000),
    }
    const { msg, ack } = fakeMessage(oversized)
    await handleDeadLetterQueue(batchOf([msg]), envWith(harness.db))

    expect(ack).toHaveBeenCalledTimes(1)
    const rows = await deadRows()
    expect(rows).toHaveLength(1)
    expect(new TextEncoder().encode(rows[0]!.payload).length).toBeLessThanOrEqual(
      QUEUE_MESSAGE_MAX_BYTES
    )
    const payload = JSON.parse(rows[0]!.payload) as {
      eventPayload: { data: { after: { data: { __webhookTruncated?: boolean } } } }
    }
    expect(payload.eventPayload.data.after.data.__webhookTruncated).toBe(true)
  })

  it('stores a malformed DLQ body raw for operator inspection and still acks', async () => {
    const { msg, ack, retry } = fakeMessage('not-a-webhook-message')
    await handleDeadLetterQueue(batchOf([msg]), envWith(harness.db))

    expect(ack).toHaveBeenCalledTimes(1)
    expect(retry).not.toHaveBeenCalled()
    const rows = await deadRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.error).toContain('not a WebhookQueueMessage')
    expect(JSON.parse(rows[0]!.payload)).toBe('not-a-webhook-message')
  })

  it('rows written from the DLQ redrive through the existing endpoint machinery', async () => {
    const { msg } = fakeMessage(webhookMessage())
    await handleDeadLetterQueue(batchOf([msg]), envWith(harness.db))
    expect(await deadRows()).toHaveLength(1)

    const send = vi.fn(async (_body: unknown, _opts?: unknown) => undefined)
    const result = await redriveDeadDeliveries(
      {
        DB: harness.db,
        WEBHOOK_QUEUE: { send } as unknown as Queue,
      } as unknown as Env,
      { scope: { tenantId: 'tenant-acme' } }
    )

    expect(result).toEqual({ redriven: 1, failed: 0 })
    expect(send).toHaveBeenCalledTimes(1)
    const sentBody = (send.mock.calls as unknown as Array<[Record<string, unknown>]>)[
      0
    ]![0] as unknown as { webhookId: string; eventPayload: { id: string } }
    expect(sentBody.webhookId).toBe('wh-1')
    expect(sentBody.eventPayload.id).toBe('evt-1')
    expect(await deadRows()).toHaveLength(0)
  })
})
