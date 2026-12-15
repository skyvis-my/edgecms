import { and, eq, or } from 'drizzle-orm'
import type { drizzle } from 'drizzle-orm/d1'
import { webhookDeliveries as deliveries } from '@/database/schema/webhooks.schema'
import type { WebhookQueueMessage } from './queue-producer'

export const deliveryColumns = {
  webhookId: deliveries.webhookId,
  eventId: deliveries.eventId,
  status: deliveries.status,
  attempts: deliveries.attempts,
  lastAttemptAt: deliveries.lastAttemptAt,
  createdAt: deliveries.createdAt,
}

export type DeliveryRow = Pick<typeof deliveries.$inferSelect, keyof typeof deliveryColumns>

export function deliveryCacheKey(webhookId: string, eventId: string): string {
  return JSON.stringify([webhookId, eventId])
}

export async function prefetchDeliveryRows(
  orm: ReturnType<typeof drizzle>,
  messages: readonly Message<WebhookQueueMessage>[],
  cache: Map<string, Promise<DeliveryRow | undefined>>
): Promise<void> {
  if (messages.length < 2) return
  const pairs = new Map<string, { webhookId: string, eventId: string }>()
  for (const { body } of messages) {
    const eventId = body.eventPayload?.id
    const { webhookId } = body
    if (eventId && webhookId) pairs.set(deliveryCacheKey(webhookId, eventId), { webhookId, eventId })
  }
  if (pairs.size < 2) return

  // Two bindings per pair, at most 100 bindings per D1 statement.
  const entries = [...pairs]
  for (let i = 0; i < entries.length; i += 50) {
    const chunk = entries.slice(i, i + 50)
    const predicates = chunk.map(([, { eventId, webhookId }]) =>
      and(eq(deliveries.eventId, eventId), eq(deliveries.webhookId, webhookId))
    )
    try {
      const rows = await orm.select(deliveryColumns).from(deliveries).where(or(...predicates)).all()
      const found = new Map(rows.map(row => [deliveryCacheKey(row.webhookId, row.eventId), row]))
      for (const [key] of chunk) cache.set(key, Promise.resolve(found.get(key)))
    } catch {
      // Leave this chunk uncached so the consumer retries each lookup on demand.
    }
  }
}
