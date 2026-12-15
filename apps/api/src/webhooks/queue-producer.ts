/**
 * Webhook queue producer for EdgeCMS.
 *
 * Listens to the event bus and enqueues webhook deliveries to Cloudflare Queues
 * for registered webhooks matching the event type.
 */

import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { webhooks } from '@/database/schema/webhooks.schema'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import type { EventType, WebhookEvent } from './event-bus'
import { outboxRepository } from './outbox.repository'
import { WEBHOOK_FANOUT_CEILING, webhooksRepository } from './webhooks.repository'
import {
  QUEUE_MESSAGE_MAX_BYTES,
  sendQueueMessages,
  serializedByteLength,
} from './queue-payload-budget'

/**
 * Queue message format for webhook delivery.
 *
 * Contains all information needed to deliver the webhook, including
 * the webhook configuration and the event payload.
 */
export interface WebhookQueueMessage {
  /** Webhook ID from the webhooks table. */
  webhookId: string
  /** Full webhook event payload (id, event, timestamp, data). */
  eventPayload: WebhookEvent
  /** HTTP(S) URL to POST the event to. */
  webhookUrl: string
  /**
   * HMAC secret for signing the payload.
   * @deprecated Never populated by the producer — secrets must not ride in
   * queue bodies. The consumer re-reads the secret from D1 at delivery time.
   * Optional only for backward compatibility with in-flight legacy messages.
   */
  webhookSecret?: string
  /**
   * Custom HTTP headers to include in the request.
   * @deprecated Never populated by the producer — the consumer re-reads
   * headers from D1 at delivery time.
   */
  webhookHeaders?: Record<string, string>
  /** Maximum number of retry attempts. */
  maxRetries: number
  /** Timeout in seconds for the HTTP request. */
  timeout: number
  /** Tenant scope for this webhook event. Always explicit: 'global' or tenant ID. */
  tenantId: string | 'global'
  /** Validate/sign the message and record a delivery without performing outbound fetch. */
  dryRun?: boolean
  /**
   * Stable correlation identity for this delivery, set by the producer at
   * enqueue time. Cloudflare Queue msg.retry() redelivers the SAME body, so
   * every attempt of one delivery shares this id and receivers can correlate
   * retries. It anchors on the EVENT id (unique per event): anchoring on the
   * originating HTTP request id instead would collide across the distinct
   * events one bulk request emits, and receivers deduping on x-request-id
   * would drop real deliveries as duplicates. The originating request id
   * rides separately in originRequestId for trace continuity.
   * Optional only for backward compatibility with in-flight legacy messages.
   * Never carries secrets or auth headers.
   */
  correlationId?: string
  /**
   * Originating HTTP request id from event metadata (metadata.requestId),
   * when the emit site propagated one. Used only to continue the inbound
   * trace (traceparent) — never as the dedup/correlation identity.
   */
  originRequestId?: string
}

const QUEUE_MAX_RETRIES = 3

/**
 * Resolve event delivery scope from event metadata.
 *
 * Contract:
 * - Tenant command events must include metadata.syncChannel tenant id.
 * - Global events resolve to 'global'.
 * - Missing/invalid syncChannel is treated as malformed and returns null.
 */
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

/**
 * Delivery policy single source of truth:
 * - global events -> only global webhooks
 * - tenant events -> only matching tenant webhooks
 */
export function canDeliver(
  webhookTenantId: string | null | undefined,
  eventScope: string | 'global'
): boolean {
  const normalizedWebhookTenant = webhookTenantId?.trim() || 'global'
  return normalizedWebhookTenant === eventScope
}

function normalizeQueueMaxRetries(value: number): number {
  if (!Number.isFinite(value)) return QUEUE_MAX_RETRIES
  return Math.min(QUEUE_MAX_RETRIES, Math.max(1, Math.trunc(value)))
}

/**
 * Resolve the stable correlation identity for a delivery at enqueue time.
 *
 * correlationId anchors on event.id (the stable event id, equal to the
 * command's outboxEventId for command events) because it is unique PER
 * EVENT. The originating HTTP request id (metadata.requestId, threaded by
 * the command engine from ctx.requestMeta.requestId) is shared by every
 * event one request emits — bulk commands included — so anchoring on it
 * collides distinct deliveries under one x-request-id and receiver-side
 * dedup drops them. It is carried separately as originRequestId purely so
 * the consumer can continue the inbound traceparent.
 *
 * Queue message bodies are immutable across msg.retry(), so producer-set
 * ids are shared by every retry of the same delivery.
 */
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

type WebhookRow = Pick<typeof webhooks.$inferSelect,
  'id' | 'tenantId' | 'url' | 'events' | 'retryMaxRetries' | 'retryTimeout'
>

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

/**
 * Map subscription rows to queue messages for an event.
 *
 * Single source of truth for tenant-scope filtering + message shaping.
 * Returns null when the event scope is malformed (missing syncChannel).
 */
export function toQueueMessages(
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
  // send time and dead-lettering after the retry ceiling.
  const queuedEvent = slimWebhookEventForQueue(event)
  return deliverableWebhooks.map((webhook) => ({
    webhookId: webhook.id,
    eventPayload: queuedEvent,
    webhookUrl: webhook.url,
    // webhookSecret / webhookHeaders intentionally omitted: secrets and
    // auth headers must not persist in queue bodies. The consumer re-reads
    // them from the webhooks table (D1) before each delivery attempt.
    // correlationId carries only a non-secret trace identity.
    correlationId: resolveCorrelationId(event),
    originRequestId: resolveOriginRequestId(event),
    maxRetries: normalizeQueueMaxRetries(webhook.retryMaxRetries),
    timeout: webhook.retryTimeout,
    tenantId: eventScope,
  }))
}

/**
 * Resolve from current tenant subscriptions. An isolate-local cache could
 * miss a webhook registered by another Worker and permanently mark its
 * publish event as sent.
 *
 * The scan is windowed at WEBHOOK_FANOUT_CEILING: one event produces at most one
 * queue message per subscription, so an unbounded read here turns a single admin
 * mutation into an unbounded D1 read, an unbounded number of sendBatch requests,
 * and an unbounded number of billed outbound POSTs inside one Worker invocation.
 * Overflow is logged and metriced with the real locked-out count — a silently
 * dropped subscriber is the same defect class as a silently dropped event.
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
    .where(and(eq(webhooks.tenantId, eventScope), eq(webhooks.enabled, true)))
    .limit(WEBHOOK_FANOUT_CEILING + 1)
    .all()

  const overflow = subscriptions.length > WEBHOOK_FANOUT_CEILING
  const windowed = overflow ? subscriptions.slice(0, WEBHOOK_FANOUT_CEILING) : subscriptions
  const matching = windowed.filter((webhook) => webhook.events.includes(event.event))

  if (overflow) {
    const enabledTotal = await webhooksRepository.countEnabledByTenant(db, eventScope)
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

export async function buildMessagesForEvent(
  db: Database,
  event: WebhookEvent
): Promise<WebhookQueueMessage[]> {
  return (await findMessagesForEvent(db, event)) ?? []
}

/**
 * Initialize the webhook queue producer.
 *
 * Registers event listeners on the event bus that query for matching webhooks
 * and enqueue delivery messages to the Cloudflare Queue.
 *
 * @param eventBus - The global event bus instance (must have on/off/emit methods)
 * @param db - D1 database binding
 * @param queue - Cloudflare Queue binding (WEBHOOK_QUEUE)
 *
 * @example
 * ```typescript
 * import { eventBus } from '@/webhooks/event-bus'
 * import { initWebhookProducer } from '@/webhooks/queue-producer'
 *
 * // In worker startup:
 * initWebhookProducer(eventBus, env.DB, env.WEBHOOK_QUEUE)
 * ```
 */
export function initWebhookProducer(
  eventBus: {
    on(eventType: EventType, callback: (event: WebhookEvent) => void | Promise<void>): void
  },
  db: D1Database,
  queue: Queue<WebhookQueueMessage>
): void {
  const orm = drizzle(db)
  // Register a single listener that handles all event types
  const eventTypes: EventType[] = [
    'entry.created',
    'entry.updated',
    'entry.deleted',
    'entry.published',
    'entry.unpublished',
    'entry.scheduled',
    'entry.bulk_updated',
    'relation.linked',
    'relation.unlinked',
    'collection.created',
    'collection.updated',
    'collection.deleted',
  ]

  for (const eventType of eventTypes) {
    eventBus.on(eventType, async (event: WebhookEvent) => {
      try {
        const messages = await findMessagesForEvent(orm, event)
        if (messages === null) return
        // A failed or oversized batch leaves the intent pending for the relay.
        await sendQueueMessages(queue, messages, {
          eventId: event.id,
          eventType: event.event,
          source: 'producer_listener',
        })

        // Close the outbox loop: the engine wrote a pending row atomically
        // with the command commit (linked via metadata.outboxEventId).
        // Best-effort — a failure here leaves the row pending for the relay.
        const outboxEventId = (event.data.metadata as { outboxEventId?: unknown } | undefined)
          ?.outboxEventId
        if (typeof outboxEventId === 'string' && outboxEventId.length > 0) {
          try {
            await outboxRepository.markSent(orm, outboxEventId)
          } catch {
            // Sweeper replays still-pending rows.
          }
        }
      } catch (error) {
        // Log error but don't throw — we don't want webhook delivery failures
        // to break the main event flow
        logger.error('webhook_enqueue_failed', {
          eventType: event.event,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  }
}
