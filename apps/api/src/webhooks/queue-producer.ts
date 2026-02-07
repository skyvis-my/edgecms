/**
 * Webhook queue producer for EdgeCMS.
 *
 * Listens to the event bus and enqueues webhook deliveries to Cloudflare Queues
 * for registered webhooks matching the event type.
 */

import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { webhooks } from '@/database/schema/webhooks.schema'
import type { EventType, WebhookEvent } from './event-bus'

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
  /** HMAC secret for signing the payload. */
  webhookSecret: string
  /** Custom HTTP headers to include in the request. */
  webhookHeaders?: Record<string, string>
  /** Maximum number of retry attempts. */
  maxRetries: number
  /** Timeout in seconds for the HTTP request. */
  timeout: number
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
        // Query for all enabled webhooks that subscribe to this event type
        // Note: SQLite doesn't have native JSON_CONTAINS, so we fetch all enabled
        // webhooks and filter in memory
        const allWebhooks = await orm
          .select()
          .from(webhooks)
          .where(eq(webhooks.enabled, true))
          .all()

        // Filter webhooks that subscribe to this event type
        const matchingWebhooks = allWebhooks.filter((webhook) => {
          const events = webhook.events as string[]
          return events.includes(event.event)
        })

        // Enqueue a delivery message for each matching webhook
        for (const webhook of matchingWebhooks) {
          const message: WebhookQueueMessage = {
            webhookId: webhook.id,
            eventPayload: event,
            webhookUrl: webhook.url,
            webhookSecret: webhook.secret,
            webhookHeaders: webhook.headers as Record<string, string> | undefined,
            maxRetries: webhook.retryMaxRetries,
            timeout: webhook.retryTimeout,
          }

          await queue.send(message)
        }
      } catch (error) {
        // Log error but don't throw — we don't want webhook delivery failures
        // to break the main event flow
        console.error(
          `Failed to enqueue webhooks for event ${event.event}:`,
          error instanceof Error ? error.message : error
        )
      }
    })
  }
}
