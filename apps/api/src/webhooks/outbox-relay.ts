import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import type { EventType, WebhookEvent } from './event-bus'
import { outboxRepository, type OutboxRow } from './outbox.repository'
import { sendQueueMessages } from './queue-payload-budget'
import type { WebhookQueueMessage } from './queue-producer'


import { eq } from 'drizzle-orm'
import { webhooks } from '@/database/schema/webhooks.schema'

export type ResolveOutboxMessages = (
  event: WebhookEvent,
  cachedWebhooks?: unknown[]
) => Promise<WebhookQueueMessage[]>

const RELAY_RETRY_DELAY_MS = 60_000

function toWebhookEvent(row: OutboxRow): WebhookEvent {
  const payload = (row.payload ?? {}) as {
    event?: EventType
    metadata?: unknown
    after?: unknown
    before?: unknown
  }
  return {
    id: row.eventId,
    event: payload.event ?? (row.eventType as EventType),
    timestamp: row.createdAt,
    data: {
      before: payload.before ?? null,
      after: payload.after,
      metadata: payload.metadata,
    },
  }
}

// fallow-ignore-next-line complexity
export async function relayOutbox(
  db: Database,
  queue?: Queue<WebhookQueueMessage> | null,
  resolveMessages?: ResolveOutboxMessages | null,
  opts?: { limit?: number; staleOnlyMs?: number }
): Promise<{ relayed: number; pending: number }> {
  if (!queue) return { relayed: 0, pending: 0 }
  let claimed: OutboxRow[]
  try {
    claimed = await outboxRepository.claimPending(db, opts?.limit ?? 20, {
      staleOnlyMs: opts?.staleOnlyMs,
    })
  } catch (err) {
    logger.warn('webhook_outbox_claim_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return { relayed: 0, pending: 0 }
  }
  if (claimed.length === 0) return { relayed: 0, pending: 0 }

  let relayed = 0
  for (const row of claimed) {
    const event = toWebhookEvent(row)
    try {
      const messages = resolveMessages ? await resolveMessages(event) : []
      // Byte-bounded batches; a throw means NOTHING was proven queued, so
      // the row stays pending for the next sweep (markFailed below).
      await sendQueueMessages(queue, messages, {
        eventId: row.eventId,
        eventType: row.eventType,
        source: 'outbox_relay',
      })
      await outboxRepository.markSent(db, row.eventId)
      relayed++
    } catch (err) {
      logger.warn('webhook_outbox_relay_failed', {
        eventId: row.eventId,
        error: err instanceof Error ? err.message : String(err),
      })
      try {
        await outboxRepository.markFailed(
          db,
          row.eventId,
          new Date(Date.now() + RELAY_RETRY_DELAY_MS).toISOString()
        )
      } catch {
      }
    }
  }
  return { relayed, pending: claimed.length - relayed }
}

// fallow-ignore-next-line unused-export
export async function relayOutboxForCommand(
  db: Database,
  queue?: Queue<WebhookQueueMessage> | null,
  event?: WebhookEvent | null,
  resolveMessages?: ResolveOutboxMessages | null
): Promise<number> {
  if (!queue || !event) return 0
  try {
    const messages = resolveMessages ? await resolveMessages(event) : []
    await sendQueueMessages(queue, messages, {
      eventId: event.id,
      eventType: event.event,
      source: 'outbox_relay_command',
    })
    await outboxRepository.markSent(db, event.id)
    return messages.length
  } catch (err) {
    logger.warn('webhook_outbox_relay_failed', {
      eventId: event.id,
      error: err instanceof Error ? err.message : String(err),
    })
    try {
      await outboxRepository.markFailed(
        db,
        event.id,
        new Date(Date.now() + RELAY_RETRY_DELAY_MS).toISOString()
      )
    } catch {
    }
    return 0
  }
}
