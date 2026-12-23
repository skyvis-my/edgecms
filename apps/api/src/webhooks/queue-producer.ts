
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { webhooks } from '@/database/schema/webhooks.schema'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import type { EventType, WebhookEvent } from './event-bus'
import { outboxRepository } from './outbox.repository'
import {
  QUEUE_MESSAGE_MAX_BYTES,
  sendQueueMessages,
  serializedByteLength,
} from './queue-payload-budget'
import { incrementMetric } from '@/observability/metrics'
import {
  WEBHOOK_FANOUT_CEILING,
  countEnabledByTenant,
  normalizedTenantScopeSql,
} from './webhooks.repository'

export interface WebhookQueueMessage {
  webhookId: string
  eventPayload: WebhookEvent
  webhookUrl: string
  // Optional for backward compatibility with in-flight bodies; producers
  // no longer populate them (consumer re-reads secret/headers from D1).
  webhookSecret?: string
  webhookHeaders?: Record<string, string>
  maxRetries: number
  timeout: number
  tenantId: string | 'global'
  dryRun?: boolean
  /**
   * Stable correlation identity anchored on the event id (unique per event),
   * set at enqueue time so every retry of this delivery shares one
   * x-request-id receivers can dedupe on. Optional only for backward
   * compatibility with in-flight legacy messages.
   */
  correlationId?: string
  /**
   * Originating HTTP request id (event metadata.requestId) when propagated;
   * used only to continue the inbound traceparent, never as dedup identity.
   */
  originRequestId?: string
}

const QUEUE_MAX_RETRIES = 3

export function resolveEventTenantScope(event: WebhookEvent): string | 'global' | null {
  const metadata = event.data.metadata as { syncChannel?: string } | undefined
  const syncChannel = metadata?.syncChannel?.trim()
  if (!syncChannel) {
    return null
  }
  if (syncChannel === 'global') {
    return 'global'
  }
  return syncChannel
}

export function canDeliver(
  webhookTenantId: string | null | undefined,
  eventScope: string | 'global'
): boolean {
  const normalizedWebhookTenant = webhookTenantId?.trim() || 'global'
  return normalizedWebhookTenant === eventScope
}

function resolveCorrelationId(event: WebhookEvent): string {
  const eventId = typeof event.id === 'string' ? event.id.trim() : ''
  if (eventId) return eventId
  const metadata = event.data.metadata as { requestId?: unknown } | undefined
  const requestId = typeof metadata?.requestId === 'string' ? metadata.requestId.trim() : ''
  return requestId || event.id
}

function resolveOriginRequestId(event: WebhookEvent): string | undefined {
  const metadata = event.data.metadata as { requestId?: unknown } | undefined
  const requestId = typeof metadata?.requestId === 'string' ? metadata.requestId.trim() : ''
  if (!requestId || requestId.length > 64) return undefined
  return requestId === resolveCorrelationId(event) ? undefined : requestId
}

function normalizeQueueMaxRetries(value: number): number {
  if (!Number.isFinite(value)) return QUEUE_MAX_RETRIES
  return Math.min(QUEUE_MAX_RETRIES, Math.max(1, Math.trunc(value)))
}

export function invalidateWebhookSubscriptionCache(): void {
  // No subscription cache remains to invalidate: the producer queries per
  // event with tenant predicates (findMessagesForEvent). Kept as a no-op so
  // webhook CRUD callers stay valid.
}

type WebhookRow = Pick<typeof webhooks.$inferSelect,
  'id' | 'tenantId' | 'url' | 'events' | 'retryMaxRetries' | 'retryTimeout'
>

function toQueueMessages(
  subscriptionRows: WebhookRow[],
  event: WebhookEvent
): WebhookQueueMessage[] | null {
  const eventScope = resolveEventTenantScope(event)
  if (eventScope === null) {
    return null
  }
  const deliverableWebhooks = subscriptionRows.filter((webhook) =>
    canDeliver(webhook.tenantId, eventScope)
  )
  // Single choke point for live emission and outbox-relay replay: slim
  // here so oversized events deliver (truncated) instead of throwing at
  // send time and dead-lettering after the retry ceiling (MAIN parity).
  const queuedEvent = slimWebhookEventForQueue(event)
  return deliverableWebhooks.map((webhook) => ({
    webhookId: webhook.id,
    eventPayload: queuedEvent,
    webhookUrl: webhook.url,
    // webhookSecret / webhookHeaders intentionally omitted: secrets and
    // auth headers must not persist in queue bodies. The consumer re-reads
    // them from the webhooks table (D1) before each delivery attempt.
    maxRetries: normalizeQueueMaxRetries(webhook.retryMaxRetries),
    timeout: webhook.retryTimeout,
    tenantId: eventScope,
    correlationId: resolveCorrelationId(event),
    originRequestId: resolveOriginRequestId(event),
  }))
}

/**
 * Tenant-predicated subscription lookup for one event. The tenant and
 * enabled predicates run in SQL (using the tenant index), so unrelated
 * tenants' rows — including their secrets — are never loaded. The scan is
 * windowed at WEBHOOK_FANOUT_CEILING: one event produces at most one queue
 * message per subscription, and overflow is logged/counted, not silent.
 */
async function findMessagesForEvent(
  db: Database,
  event: WebhookEvent
): Promise<WebhookQueueMessage[] | null> {
  const eventScope = resolveEventTenantScope(event)
  if (eventScope === null) {
    logger.warn('webhook_enqueue_malformed_scope_dropped', {
      eventId: event.id,
      eventType: event.event,
    })
    return null
  }

  // One row past the ceiling is what proves the ceiling was reached.
  const subscriptions = await db
    .select({
      id: webhooks.id,
      tenantId: webhooks.tenantId,
      url: webhooks.url,
      events: webhooks.events,
      retryMaxRetries: webhooks.retryMaxRetries,
      retryTimeout: webhooks.retryTimeout,
    })
    .from(webhooks)
    .where(and(eq(normalizedTenantScopeSql(), eventScope), eq(webhooks.enabled, true)))
    .limit(WEBHOOK_FANOUT_CEILING + 1)
    .all()

  const overflow = subscriptions.length > WEBHOOK_FANOUT_CEILING
  const windowed = overflow ? subscriptions.slice(0, WEBHOOK_FANOUT_CEILING) : subscriptions
  const matching = windowed.filter((webhook) =>
    (webhook.events as EventType[]).includes(event.event)
  )

  if (overflow) {
    const enabledTotal = await countEnabledByTenant(db, eventScope)
    logger.warn('webhook_subscription_fanout_truncated', {
      eventId: event.id,
      eventType: event.event,
      tenantScope: eventScope,
      ceiling: WEBHOOK_FANOUT_CEILING,
      enabledSubscriptions: enabledTotal,
      delivered: matching.length,
      truncated: Math.max(1, enabledTotal - WEBHOOK_FANOUT_CEILING),
    })
    incrementMetric('webhook_fanout_truncated_total', {})
  }

  return toQueueMessages(matching, event)
}

/**
 * Slimming threshold for queue-bound events. The platform cap is
 * QUEUE_MESSAGE_MAX_BYTES (128_000); events above this budget get their
 * entry `data` replaced with a truncated marker so the delivery still
 * happens instead of dead-lettering deterministically on every retry.
 * Receivers can detect `data.__webhookTruncated === true` and refetch the
 * entry through the API when they need the full payload.
 */
export const WEBHOOK_EVENT_SLIM_THRESHOLD_BYTES = 100_000

function truncateEntryData(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const record = row as Record<string, unknown>
  const data = record.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return row
  return {
    ...record,
    data: { __webhookTruncated: true, keys: Object.keys(data).slice(0, 20) },
  }
}

function minimalEntrySummary(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const record = row as Record<string, unknown>
  const summary: Record<string, unknown> = {}
  for (const key of ['id', 'slug', 'status', 'collectionId', 'tenantId', 'createdAt', 'updatedAt', 'publishedAt']) {
    const value = record[key]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
      summary[key] = value
    }
  }
  summary.data = { __webhookTruncated: true, keys: [] }
  return summary
}

/**
 * Return a queue-safe copy of an oversized event. Small events pass
 * through untouched (same object). Slimming only replaces entry `data`
 * payloads; ids, slugs, statuses, timestamps, and metadata are kept.
 */
export function slimWebhookEventForQueue(event: WebhookEvent): WebhookEvent {
  const sizeOf = (candidate: WebhookEvent) => serializedByteLength(candidate) ?? Number.POSITIVE_INFINITY
  if (sizeOf(event) <= WEBHOOK_EVENT_SLIM_THRESHOLD_BYTES) return event

  const data = (event.data ?? {}) as { before?: unknown; after?: unknown; metadata?: unknown }
  let candidate: WebhookEvent = {
    ...event,
    data: { ...data, after: truncateEntryData(data.after) },
  }
  if (sizeOf(candidate) > WEBHOOK_EVENT_SLIM_THRESHOLD_BYTES) {
    candidate = { ...candidate, data: { ...candidate.data, before: truncateEntryData(data.before) } }
  }
  if (sizeOf(candidate) > QUEUE_MESSAGE_MAX_BYTES) {
    const current = candidate.data as { before?: unknown; after?: unknown; metadata?: unknown }
    candidate = {
      ...candidate,
      data: {
        ...current,
        after: minimalEntrySummary(current.after),
        before: minimalEntrySummary(current.before),
      },
    }
  }
  incrementMetric('webhook_payload_slimmed_total', { event: event.event })
  logger.warn('webhook_payload_slimmed_for_queue', {
    eventId: event.id,
    eventType: event.event,
    originalBytes: sizeOf(event),
    slimmedBytes: sizeOf(candidate),
    maxBytes: QUEUE_MESSAGE_MAX_BYTES,
  })
  return candidate
}

export async function buildMessagesForEvent(
  db: Database,
  event: WebhookEvent,
  cachedWebhooks?: WebhookRow[]
): Promise<WebhookQueueMessage[]> {
  // Propagate lookup failures (MAIN parity): returning [] here made
  // outbox-relay callers markSent intents whose deliveries never queued.
  if (cachedWebhooks) {
    const matching = cachedWebhooks.filter((webhook) =>
      (webhook.events as EventType[]).includes(event.event)
    )
    const messages = toQueueMessages(matching, event)
    if (messages === null) {
      logger.warn('webhook_enqueue_malformed_scope_dropped', {
        eventId: event.id,
        eventType: event.event,
      })
      return []
    }
    return messages
  }
  return (await findMessagesForEvent(db, event)) ?? []
}

export function initWebhookProducer(
  eventBus: {
    on(eventType: EventType, callback: (event: WebhookEvent) => void | Promise<void>): void
  },
  db: D1Database,
  queue: Queue<WebhookQueueMessage>
): void {
  const orm = drizzle(db)

  const eventTypes: EventType[] = [
    'entry.created',
    'entry.updated',
    'entry.deleted',
    'entry.published',
    'entry.unpublished',
    'entry.scheduled',
    'entry.schedule_cancelled',
    'entry.bulk_updated',
    'relation.linked',
    'relation.unlinked',
    'collection.created',
    'collection.updated',
    'collection.deleted',
    'tenant.created',
    'tenant.activated',
    'tenant.suspended',
    'tenant.deleted',
    'tenant.limit_reached',
  ]

  for (const eventType of eventTypes) {
    eventBus.on(eventType, async (event: WebhookEvent) => {
      try {
        const messages = await findMessagesForEvent(orm, event)
        if (messages === null) {
          return
        }

        // Byte-bounded batches; a throw leaves the outbox intent pending
        // for the relay (nothing was proven queued).
        await sendQueueMessages(queue, messages, {
          eventId: event.id,
          eventType: event.event,
          source: 'producer_listener',
        })

        const outboxEventId = (event.data.metadata as { outboxEventId?: unknown } | undefined)
          ?.outboxEventId
        if (typeof outboxEventId === 'string' && outboxEventId.length > 0) {
          try {
            await outboxRepository.markSent(orm, outboxEventId)
          } catch {
          }
        }
      } catch (error) {
        logger.error('webhook_enqueue_failed', {
          eventType: event.event,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  }
}
