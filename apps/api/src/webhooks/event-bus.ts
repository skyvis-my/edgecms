

import { logger } from '@/observability/logger'

export type EventType =
  | 'entry.created'
  | 'entry.updated'
  | 'entry.deleted'
  | 'entry.published'
  | 'entry.unpublished'
  | 'entry.scheduled'
  | 'entry.schedule_cancelled'
  | 'entry.bulk_updated'
  | 'relation.linked'
  | 'relation.unlinked'
  | 'collection.created'
  | 'collection.updated'
  | 'collection.deleted'
  | 'tenant.created'
  | 'tenant.activated'
  | 'tenant.suspended'
  | 'tenant.deleted'
  | 'tenant.limit_reached'

export interface WebhookEvent {
  id: string
  event: EventType
  timestamp: string
  data: {
    before?: unknown
    after?: unknown
    metadata?: unknown
  }
}

type EventListener = (event: WebhookEvent) => void | Promise<void>


class EventBus {
  private listeners: Map<EventType, EventListener[]> = new Map()

  private dispatchEvent(callbacks: EventListener[], event: WebhookEvent): Promise<void> {
    return Promise.allSettled(
      callbacks.map(async (cb) => {
        try {
          await cb(event)
        } catch (err) {
          logger.error('event_listener_error', { error: err instanceof Error ? err.message : String(err) })
        }
      })
    ).then(() => undefined)
  }

  on(eventType: EventType, callback: EventListener): void {
    const existing = this.listeners.get(eventType) || []
    this.listeners.set(eventType, [...existing, callback])
  }

  off(eventType: EventType, callback: EventListener): void {
    const existing = this.listeners.get(eventType) || []
    this.listeners.set(
      eventType,
      existing.filter((cb) => cb !== callback)
    )
  }

  removeAllListeners(eventType?: EventType): void {
    if (eventType) {
      this.listeners.delete(eventType)
    } else {
      this.listeners.clear()
    }
  }

  async emit(
    eventType: EventType,
    data: {
      before?: unknown
      after?: unknown
      metadata?: unknown
    },
    options?: {
      mode?: 'async' | 'sync'
      eventId?: string
    }
  ): Promise<void> {
    // Replay-dedup contract (MAIN parity): reuse metadata.outboxEventId
    // (the UNIQUE outbox event_id) so live delivery and any later
    // outbox-relay replay share one event id and consumer dedup collapses
    // recovery duplicates instead of re-POSTing the webhook.
    const outboxEventId = (data.metadata as { outboxEventId?: unknown } | undefined)
      ?.outboxEventId
    const stableId =
      options?.eventId ??
      (typeof outboxEventId === 'string' && outboxEventId.length > 0
        ? outboxEventId
        : crypto.randomUUID())
    const event: WebhookEvent = {
      id: stableId,
      event: eventType,
      timestamp: new Date().toISOString(),
      data,
    }

    const callbacks = this.listeners.get(eventType) || []
    if (callbacks.length === 0) {
      return
    }

    return this.dispatchEvent(callbacks, event)
  }

  async emitSync(
    eventType: EventType,
    data: {
      before?: unknown
      after?: unknown
      metadata?: unknown
    },
    options?: {
      eventId?: string
    }
  ): Promise<void> {
    await this.emit(eventType, data, { ...options, mode: 'sync' })
  }
}


export const eventBus = new EventBus()
