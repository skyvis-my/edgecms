import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { eventBus as defaultEventBus, type EventType } from '@/webhooks/event-bus'
import { outboxRepository } from '@/webhooks/outbox.repository'
import type {
  ResolvedHostPolicies,
  TenantLimitReached,
  TenantEventType,
  TenantLifecycleEvent,
} from './host-policies'

type TenantSnapshot = TenantLifecycleEvent['tenant']

type EventBusLike = {
  emit: (
    eventType: EventType,
    data: { before?: unknown; after?: unknown; metadata?: unknown },
    options?: { mode?: 'async' | 'sync' }
  ) => Promise<void>
}

export interface TenantEventPublisher {
  publish(
    event: TenantEventType,
    tenant: TenantSnapshot,
    details?: {
      previousStatus?: string
      actorId?: string
      limit?: TenantLimitReached
      /**
       * When supplied, a durable outbox intent is enqueued BEFORE the live
       * emit (MAIN publishing-effects parity), linked via
       * `metadata.outboxEventId` so relay replay dedups against live
       * delivery. Callers that already committed a tenant row (tenants
       * service) pass their `db`.
       */
      db?: Database
    }
  ): Promise<void>
}

export function tenantStatusTransitionEvent(
  previousStatus: string,
  nextStatus: string
): TenantEventType | null {
  if (previousStatus === nextStatus) return null
  if (nextStatus === 'active') return 'tenant.activated'
  if (nextStatus === 'suspended') return 'tenant.suspended'
  return null
}

export function createTenantEventPublisher(
  host: Pick<ResolvedHostPolicies, 'onTenantEvent'>,
  bus: EventBusLike = defaultEventBus
): TenantEventPublisher {
  return {
    async publish(event, tenant, details = {}) {
      const snapshot: TenantSnapshot = {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
      }
      const metadata: Record<string, unknown> = {
        syncChannel: 'global',
        tenantId: snapshot.id,
        previousStatus: details.previousStatus,
        actorId: details.actorId,
        ...(details.limit && { limit: details.limit }),
      }
      if (details.db) {
        const outboxEventId = crypto.randomUUID()
        metadata.outboxEventId = outboxEventId
        try {
          await outboxRepository.enqueue(details.db, {
            eventId: outboxEventId,
            eventType: event,
            payload: { event, metadata, after: snapshot, before: null },
            tenantScope: 'global',
            commandId: null,
          })
        } catch (err) {
          logger.error('tenant_event_outbox_enqueue_failed', {
            event,
            tenantId: snapshot.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      try {
        await bus.emit(
          event,
          {
            after: snapshot,
            metadata,
          },
          { mode: 'sync' }
        )
      } catch (err) {
        logger.error('tenant_event_bus_emit_failed', {
          event,
          tenantId: snapshot.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }

      if (!host.onTenantEvent) return
      const payload: TenantLifecycleEvent = {
        id: crypto.randomUUID(),
        event,
        timestamp: new Date().toISOString(),
        tenant: snapshot,
        ...(details.previousStatus !== undefined && { previousStatus: details.previousStatus }),
        ...(details.actorId !== undefined && { actorId: details.actorId }),
        ...(details.limit && { limit: details.limit }),
      }
      try {
        await host.onTenantEvent(payload)
      } catch (err) {
        logger.error('host_tenant_event_listener_failed', {
          event,
          tenantId: snapshot.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },
  }
}
