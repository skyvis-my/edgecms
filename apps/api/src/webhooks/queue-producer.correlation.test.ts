/**
 * Regression tests: the queue message carries a stable correlationId set at
 * enqueue time (queue bodies are immutable across msg.retry(), so all attempts
 * of one delivery share it), and it never carries secrets — preserving the
 * existing guarantee that webhookSecret/webhookHeaders stay out of payloads.
 */

import { describe, expect, it } from 'bun:test'
import { toQueueMessages, type WebhookQueueMessage } from './queue-producer'
import type { WebhookEvent } from './event-bus'

const SUBSCRIBER = {
  id: 'webhook-1',
  tenantId: 'global',
  url: 'https://example.com/hook',
  secret: 'super-secret-do-not-enqueue',
  headers: { Authorization: 'Bearer do-not-enqueue' },
  events: ['entry.created'],
  enabled: true,
  retryMaxRetries: 5,
  retryTimeout: 30,
} as unknown as Parameters<typeof toQueueMessages>[0][number]

function event(metadata: Record<string, unknown>, id = '11111111-2222-3333-4444-555555555555'): WebhookEvent {
  return {
    id,
    event: 'entry.created',
    timestamp: '2026-01-01T00:00:00.000Z',
    data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global', ...metadata } },
  }
}

describe('webhook queue message correlation identity', () => {
  it('sets correlationId to the stable event id at enqueue time', () => {
    const ev = event({ outboxEventId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })
    const messages = toQueueMessages([SUBSCRIBER], ev)
    expect(messages).not.toBeNull()
    expect(messages!.map((m) => m.correlationId)).toEqual([ev.id])
  })

  it('all messages for one event share the same correlationId', () => {
    const second = { ...SUBSCRIBER, id: 'webhook-2' } as unknown as typeof SUBSCRIBER
    const ev = event({})
    const messages = toQueueMessages([SUBSCRIBER, second], ev)
    expect(messages).toHaveLength(2)
    expect(messages![0]!.correlationId).toBe(messages![1]!.correlationId)
    expect(messages![0]!.correlationId).toBe(ev.id)
  })

  it('anchors correlationId on the event id and carries metadata.requestId separately as originRequestId', () => {
    // requestId-first anchoring collided distinct events from one bulk
    // request under a single x-request-id (receiver dedup drops them);
    // requestId now rides along only for traceparent continuity.
    const requestId = '4bf92f35-77b3-4da6-a3ce-929d0e0e4736'
    const ev = event({ requestId })
    const messages = toQueueMessages([SUBSCRIBER], ev)
    expect(messages![0]!.correlationId).toBe(ev.id)
    expect(messages![0]!.originRequestId).toBe(requestId)
  })

  it('ignores oversized or blank metadata.requestId and keeps the event id anchor', () => {
    const ev1 = event({ requestId: 'x'.repeat(200) })
    expect(toQueueMessages([SUBSCRIBER], ev1)![0]!.correlationId).toBe(ev1.id)
    const ev2 = event({ requestId: '   ' })
    expect(toQueueMessages([SUBSCRIBER], ev2)![0]!.correlationId).toBe(ev2.id)
  })

  it('correlationId rides in the body but secrets never do', () => {
    const messages = toQueueMessages([SUBSCRIBER], event({}))
    const body = messages![0]! as unknown as WebhookQueueMessage
    expect(body.correlationId).toBeTruthy()
    const raw = JSON.stringify(body)
    expect('webhookSecret' in body).toBe(false)
    expect('webhookHeaders' in body).toBe(false)
    expect(raw).not.toContain('super-secret-do-not-enqueue')
    expect(raw).not.toContain('Bearer do-not-enqueue')
  })
})
