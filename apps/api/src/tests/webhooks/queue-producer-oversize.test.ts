/**
 * Oversized webhook events must still deliver a slimmed message.
 *
 * Every event carries full before/after entry rows. A large-content entry
 * pushed each WebhookQueueMessage past the 128_000-byte queue cap, so
 * sendQueueMessages threw before sending anything and the outbox relay
 * dead-lettered the event after 10 attempts — publish succeeded, webhook
 * could never deliver. The producer must slim oversized entry data
 * (marked truncated) instead of losing the event deterministically.
 */
import { describe, expect, it } from 'bun:test'
import { toQueueMessages, type WebhookQueueMessage } from '../../webhooks/queue-producer'
import { QUEUE_MESSAGE_MAX_BYTES, serializedByteLength } from '../../webhooks/queue-payload-budget'
import type { WebhookEvent } from '../../webhooks/event-bus'

const subscription = {
  id: 'hook-1',
  tenantId: 'acme',
  url: 'https://receiver.example/hook',
  events: ['entry.published'],
  retryMaxRetries: 3,
  retryTimeout: 10_000,
}

function oversizeEvent(): WebhookEvent {
  return {
    id: 'evt-oversize-1',
    event: 'entry.published',
    timestamp: '2026-12-14T00:00:00.000Z',
    data: {
      before: null,
      after: {
        id: 'entry-1',
        slug: 'big-post',
        status: 'published',
        collectionId: 'col-1',
        data: { body: 'x'.repeat(200_000), title: 'Big' },
      },
      metadata: { syncChannel: 'acme', actor: { userId: 'user-1', source: 'rest' } },
    },
  } as unknown as WebhookEvent
}

describe('toQueueMessages oversized events', () => {
  it('slims oversized entry data so the queue message fits the cap', () => {
    const messages = toQueueMessages([subscription], oversizeEvent()) as WebhookQueueMessage[]
    expect(messages).not.toBeNull()
    expect(messages).toHaveLength(1)

    const message = messages[0]!
    const bytes = serializedByteLength(message)
    expect(bytes).not.toBeNull()
    expect(bytes!).toBeLessThanOrEqual(QUEUE_MESSAGE_MAX_BYTES)

    const after = message.eventPayload.data.after as {
      id?: string
      slug?: string
      data?: Record<string, unknown>
    }
    expect(after.id).toBe('entry-1')
    expect(after.slug).toBe('big-post')
    expect(after.data?.__webhookTruncated).toBe(true)
    expect(message.eventPayload.id).toBe('evt-oversize-1')
  })

  it('leaves small events untouched', () => {
    const event = {
      id: 'evt-small-1',
      event: 'entry.published',
      timestamp: '2026-12-14T00:00:00.000Z',
      data: {
        before: null,
        after: { id: 'entry-2', slug: 'small', status: 'published', data: { title: 'Hi' } },
        metadata: { syncChannel: 'acme' },
      },
    } as unknown as WebhookEvent
    const messages = toQueueMessages([subscription], event) as WebhookQueueMessage[]
    const after = messages[0]!.eventPayload.data.after as { data?: Record<string, unknown> }
    expect(after.data).toEqual({ title: 'Hi' })
  })
})
