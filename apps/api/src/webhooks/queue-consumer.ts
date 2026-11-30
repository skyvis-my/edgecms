/**
 * Webhook queue consumer for EdgeCMS.
 *
 * Processes batches of webhook delivery messages from Cloudflare Queues,
 * delivers HTTP POST requests with HMAC signatures, tracks delivery attempts,
 * and implements exponential backoff retry logic.
 */

import { drizzle } from 'drizzle-orm/d1'
import { and, eq } from 'drizzle-orm'
import { webhooks, webhookDeliveries } from '@/database/schema/webhooks.schema'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { buildTraceparent, isValidInboundRequestId } from '@/observability/tracing'
import {
  canDeliver,
  resolveEventTenantScope,
  type WebhookQueueMessage,
} from './queue-producer'
import {
  resolveWebhookDestinationPolicy,
  validateWebhookDestination,
} from './webhook-destination-policy'
import { isUniqueConstraintViolation } from './outbox.repository'
import { recordDeadDelivery } from './dead-letter.repository'
import { calculateBackoffDelay, signPayload } from './webhook-delivery.service'
import { stripReservedWebhookHeaders } from './webhooks.service'

const QUEUE_MAX_RETRIES = 5
const MIN_WEBHOOK_TIMEOUT_SECONDS = 5
const MAX_WEBHOOK_TIMEOUT_SECONDS = 120
export const WEBHOOK_CONSUMER_CONCURRENCY = 5

/**
 * Extra time an `in_flight` claim outlives the attempt that took it, so a slow
 * but healthy delivery is not stolen mid-flight, plus the delay used to re-queue
 * a message whose delivery another attempt currently owns.
 */
const IN_FLIGHT_LEASE_GRACE_MS = 30_000
const IN_FLIGHT_DEFER_DELAY_SECONDS = 30

/** Re-queue delay while dead_deliveries cannot be written (D1 unavailable). */
const DEAD_LETTER_PERSIST_RETRY_DELAY_SECONDS = 60

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
) {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map((item) => fn(item)))
  }
}

function clampRetryMaxRetries(value: number): number {
  if (!Number.isFinite(value)) return QUEUE_MAX_RETRIES
  return Math.min(QUEUE_MAX_RETRIES, Math.max(1, Math.trunc(value)))
}

function clampWebhookTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value)) return 30
  return Math.min(MAX_WEBHOOK_TIMEOUT_SECONDS, Math.max(MIN_WEBHOOK_TIMEOUT_SECONDS, Math.trunc(value)))
}

type DeliveryRow = typeof webhookDeliveries.$inferSelect

type DeliveryValues = {
  id: string
  webhookId: string
  eventId: string
  eventType: string
  payload: Record<string, unknown>
  status: string
  attempts: number
  lastAttemptAt: string
  nextRetryAt: string | null
  responseStatus: number
  responseBody: string
  createdAt: string
}

/**
 * H2 dedup: find an existing delivery row for (eventId, webhookId).
 * Fail-open (undefined) on mock drivers that cannot serve the query —
 * delivery then proceeds and the insert path still dedups via UNIQUE.
 */
async function findExistingDelivery(
  orm: ReturnType<typeof drizzle>,
  eventId: string,
  webhookId: string
): Promise<DeliveryRow | undefined> {
  try {
    const chain = orm
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.eventId, eventId), eq(webhookDeliveries.webhookId, webhookId)))
      .limit(1) as unknown as {
      all?: () => Promise<DeliveryRow[]>
    } & PromiseLike<DeliveryRow[]>
    const rows = typeof chain.all === 'function' ? await chain.all() : await chain
    return rows[0]
  } catch {
    return undefined
  }
}

/**
 * H2 dedup: insert a delivery row, collapsing queue at-least-once
 * redelivery into an update of the existing (eventId, webhookId) row
 * instead of inflating retry accounting with duplicate rows.
 */
async function recordDelivery(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues
): Promise<void> {
  try {
    await orm.insert(webhookDeliveries).values(values)
    return
  } catch (err) {
    if (!isUniqueConstraintViolation(err)) throw err
  }
  // UNIQUE hit: update the existing row (race or redelivery).
  await updateDeliveryRow(orm, values)
}

/**
 * Best-effort UPDATE of the existing (eventId, webhookId) delivery row.
 * Fail-open on mock drivers without an update chain, mirroring recordDelivery.
 */
async function updateDeliveryRow(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues
): Promise<void> {
  try {
    const updateFn = (orm as unknown as { update?: unknown }).update
    if (typeof updateFn !== 'function') return
    const chain = (
      updateFn as (table: typeof webhookDeliveries) => {
        set: (v: Record<string, unknown>) => unknown
      }
    )(webhookDeliveries).set({
      eventType: values.eventType,
      payload: values.payload,
      status: values.status,
      attempts: values.attempts,
      lastAttemptAt: values.lastAttemptAt,
      nextRetryAt: values.nextRetryAt,
      responseStatus: values.responseStatus,
      responseBody: values.responseBody,
    }) as unknown as {
      where?: (cond: unknown) => Promise<unknown> | unknown
      run?: () => Promise<unknown>
    } & PromiseLike<unknown>
    if (chain && typeof chain.where === 'function') {
      await chain.where(
        and(
          eq(webhookDeliveries.eventId, values.eventId),
          eq(webhookDeliveries.webhookId, values.webhookId)
        )
      )
      return
    }
    if (chain && typeof chain.run === 'function') {
      await chain.run()
      return
    }
    await chain
  } catch {
    // Best-effort dedup update; the row already exists.
  }
}

/**
 * A claim is live (another attempt owns the delivery) while it is younger than
 * the owning attempt's worst-case duration: its own HTTP timeout plus grace.
 */
function inFlightLeaseMs(timeoutSeconds: number): number {
  return clampWebhookTimeoutSeconds(timeoutSeconds) * 1000 + IN_FLIGHT_LEASE_GRACE_MS
}

function isInFlightLive(row: DeliveryRow, leaseMs: number): boolean {
  const stamp = Date.parse(String(row.lastAttemptAt ?? row.createdAt ?? ''))
  if (!Number.isFinite(stamp)) return false
  return Date.now() - stamp < leaseMs
}

type DeliveryClaim = 'claimed' | 'already-delivered' | 'in-flight'

/**
 * H2/W2a: atomically take ownership of one (eventId, webhookId) delivery BEFORE
 * the outbound POST. The pre-POST write is what closes the duplicate window:
 * the terminal status used to be recorded only AFTER the request, so an
 * eviction between the POST and the write redelivered into a second live POST.
 *
 * The claim rides the existing UNIQUE(event_id, webhook_id) index — insert if
 * absent (atomic), otherwise re-lease the row — and the attempt number lives in
 * `attempts`, so one row tracks one logical delivery across queue redeliveries.
 */
async function claimDelivery(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues,
  leaseMs: number
): Promise<DeliveryClaim> {
  const resolveExisting = async (existing: DeliveryRow): Promise<DeliveryClaim> => {
    if (existing.status === 'delivered') return 'already-delivered'
    if (existing.status === 'in_flight' && isInFlightLive(existing, leaseMs)) return 'in-flight'
    await updateDeliveryRow(orm, values)
    return 'claimed'
  }

  const existing = await findExistingDelivery(orm, values.eventId, values.webhookId)
  if (existing) return resolveExisting(existing)

  try {
    await orm.insert(webhookDeliveries).values(values)
    return 'claimed'
  } catch (err) {
    if (!isUniqueConstraintViolation(err)) throw err
    const raced = await findExistingDelivery(orm, values.eventId, values.webhookId)
    // Fail-open: a driver that cannot read the row back still proceeds, and the
    // result write below collapses into the existing row via UNIQUE.
    if (!raced) return 'claimed'
    return resolveExisting(raced)
  }
}

/**
 * Terminal accounting for a delivery that will not be attempted again: mark the
 * row 'failed', persist to dead_deliveries, and only ack once the dead row is
 * safely stored, so exhaustion is never silently dropped.
 */
async function finalizeFailedDelivery(
  orm: ReturnType<typeof drizzle>,
  env: Env,
  msg: Message<WebhookQueueMessage>,
  values: DeliveryValues,
  message: WebhookQueueMessage,
  error: string
): Promise<void> {
  await recordDelivery(orm, { ...values, status: 'failed', nextRetryAt: null })
  const persisted = await recordDeadDelivery(env.DB, {
    payload: message,
    error,
    attempts: values.attempts,
  })
  if (persisted) {
    msg.ack()
  } else {
    msg.retry({ delaySeconds: DEAD_LETTER_PERSIST_RETRY_DELAY_SECONDS })
  }
}

/**
 * Build outbound trace headers (traceparent + x-request-id +
 * x-webhook-delivery-id) for one delivery attempt.
 *
 * Correlation contract:
 * - `x-request-id` carries the STABLE delivery correlationId embedded in the
 *   queue message by the producer at enqueue time. Cloudflare Queue
 *   msg.retry() redelivers the same body, so every attempt of one delivery
 *   shares this id, and it links back to the originating request's committed
 *   event (event id == command outboxEventId for command events). Legacy
 *   in-flight messages without the field fall back to the stable event id;
 *   only a malformed/missing event id degrades to a per-attempt id.
 * - `traceparent` derives its trace id deterministically from the same
 *   correlation id (stable across retries), while its span id is fresh per
 *   attempt — standard W3C child-span semantics for repeated deliveries.
 * - `x-webhook-delivery-id` is the per-attempt deliveryAttemptId: distinct
 *   from the stable correlation identity above.
 *
 * Naming honesty: the originating HTTP request's trace id is NOT available
 * at enqueue time (the command engine does not propagate ctx.requestMeta
 * into event metadata), so correlation anchors on the event/command id
 * rather than the inbound request trace.
 */
function buildOutboundTraceHeaders(message: WebhookQueueMessage): Record<string, string> {
  const candidate = (message.correlationId ?? message.eventPayload?.id ?? '').trim()
  const correlationId = isValidInboundRequestId(candidate) ? candidate : undefined
  const deliveryAttemptId = crypto.randomUUID()
  const stableCorrelationId = correlationId ?? deliveryAttemptId
  return {
    'x-request-id': stableCorrelationId,
    'x-webhook-delivery-id': deliveryAttemptId,
    traceparent: buildTraceparent(stableCorrelationId),
  }
}

/**
 * Deliver a webhook HTTP POST request.
 *
 * Makes an HTTP POST request to the webhook URL with the event payload,
 * HMAC signature, and custom headers. Enforces the configured timeout.
 *
 * @param message - The webhook queue message
 * @returns Promise resolving to { success, status, body }
 */
async function deliverWebhook(message: WebhookQueueMessage): Promise<{
  success: boolean
  status: number
  body: string
}> {
  try {
    const signingHeaders = await signPayload(message.webhookSecret ?? '', message.eventPayload)

    if (message.dryRun) {
      return {
        success: true,
        status: 204,
        body: 'Dry-run delivery: signed payload validated without outbound fetch.',
      }
    }

    // Build headers. Trace headers propagate the delivery correlation id
    // (stable across retries via the queue message body) and webhook-configured
    // headers keep precedence over them — EXCEPT for reserved signing names,
    // which are stripped from stored config and merged last from the HMAC, so a
    // webhook row can never replace the signature it is supposed to carry.
    const traceHeaders = buildOutboundTraceHeaders(message)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'EdgeCMS-Webhooks/1.0',
      ...traceHeaders,
      ...stripReservedWebhookHeaders(message.webhookHeaders),
      ...signingHeaders,
    }

    // Make HTTP POST request with timeout. Redirects are refused: following
    // them would bypass the SSRF destination validation applied to webhookUrl.
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), message.timeout * 1000)
    let response: Response
    try {
      response = await fetch(message.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(message.eventPayload),
        signal: controller.signal,
        redirect: 'manual',
      })
    } finally {
      clearTimeout(timeoutId)
    }

    if (response.status >= 300 && response.status < 400) {
      return {
        success: false,
        status: response.status,
        body: `Delivery refused: webhook endpoint returned redirect (${response.status}); redirects are not followed`,
      }
    }

    // Read response body (limit to 10KB to avoid memory issues)
    const bodyText = await response.text()
    const truncatedBody = bodyText.slice(0, 10240)

    return {
      success: response.ok,
      status: response.status,
      body: truncatedBody,
    }
  } catch (error) {
    // Handle fetch errors (network errors, timeouts, etc.)
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    return {
      success: false,
      status: 0,
      body: `Delivery failed: ${errorMessage}`,
    }
  }
}

/**
 * Cloudflare Queue consumer handler for webhook delivery.
 *
 * Processes batches of webhook delivery messages, attempts delivery,
 * records results in the webhook_deliveries table, and implements
 * retry logic with exponential backoff.
 *
 * @param batch - Batch of messages from Cloudflare Queue
 * @param env - Cloudflare Worker environment bindings
 *
 * @example
 * ```typescript
 * // In worker main.ts:
 * export default {
 *   async queue(batch, env) {
 *     await handleQueue(batch, env)
 *   }
 * }
 * ```
 */
export async function handleQueue(
  batch: MessageBatch<WebhookQueueMessage>,
  env: Env
): Promise<void> {
  const orm = drizzle(env.DB)

  await runWithConcurrency(batch.messages, WEBHOOK_CONSUMER_CONCURRENCY, async (msg) => {
    const message = msg.body

    try {
      // Defense-in-depth: re-validate webhook existence and tenant scope before delivery.
      const rows = await orm
        .select()
        .from(webhooks)
        .where(eq(webhooks.id, message.webhookId))
        .limit(1)
        .all()
      const webhook = rows[0]
      const eventScope = resolveEventTenantScope(message.eventPayload)
      if (eventScope === null) {
        logger.warn('webhook_delivery_malformed_scope_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          messageTenantId: message.tenantId,
        })
        msg.ack()
        return
      }

      if (!webhook || webhook.enabled !== true || !canDeliver(webhook.tenantId, eventScope)) {
        logger.warn('webhook_delivery_scope_mismatch_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          messageTenantId: message.tenantId,
          resolvedEventScope: eventScope,
          webhookTenantId: webhook?.tenantId ?? null,
        })
        msg.ack()
        return
      }

      const destinationValidation = validateWebhookDestination(
        webhook.url,
        resolveWebhookDestinationPolicy(env)
      )
      if (!destinationValidation.valid) {
        logger.warn('webhook_delivery_invalid_destination_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          error: destinationValidation.error,
        })
        msg.ack()
        return
      }

      const effectiveMessage: WebhookQueueMessage = {
        ...message,
        webhookUrl: webhook.url,
        webhookSecret: webhook.secret,
        webhookHeaders: (webhook.headers as Record<string, string> | null | undefined) ?? undefined,
        maxRetries: clampRetryMaxRetries(webhook.retryMaxRetries),
        timeout: clampWebhookTimeoutSeconds(webhook.retryTimeout),
      }

      // H2/W2a dedup: claim the (eventId, webhookId) delivery BEFORE the POST so
      // that queue at-least-once redelivery — including a worker evicted between
      // the request and the result write — can never fire a second live POST.
      const currentAttempt = (msg.attempts || 0) + 1
      const deliveryValues: DeliveryValues = {
        id: crypto.randomUUID(),
        webhookId: message.webhookId,
        eventId: message.eventPayload.id,
        eventType: message.eventPayload.event,
        payload: message.eventPayload as unknown as Record<string, unknown>,
        status: 'in_flight',
        attempts: currentAttempt,
        lastAttemptAt: new Date().toISOString(),
        nextRetryAt: null,
        responseStatus: 0,
        responseBody: '',
        createdAt: new Date().toISOString(),
      }
      const claim = await claimDelivery(
        orm,
        deliveryValues,
        inFlightLeaseMs(effectiveMessage.timeout)
      )

      if (claim === 'already-delivered') {
        logger.info('webhook_delivery_duplicate_skipped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
        })
        msg.ack()
        return
      }

      if (claim === 'in-flight') {
        logger.warn('webhook_delivery_in_flight_deferred', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          attempt: currentAttempt,
        })
        if (currentAttempt >= effectiveMessage.maxRetries) {
          await finalizeFailedDelivery(
            orm,
            env,
            msg,
            deliveryValues,
            message,
            `Delivery deferred: another attempt still held the in-flight claim when the retry budget ran out after ${currentAttempt} attempts`
          )
        } else {
          msg.retry({ delaySeconds: IN_FLIGHT_DEFER_DELAY_SECONDS })
        }
        return
      }

      // Attempt delivery
      const result = await deliverWebhook(effectiveMessage)

      if (result.success) {
        // Delivery succeeded — record as 'delivered'
        await recordDelivery(orm, {
          ...deliveryValues,
          status: 'delivered',
          responseStatus: result.status,
          responseBody: result.body,
        })

        // Acknowledge the message to remove it from the queue
        msg.ack()
      } else {
        // Delivery failed
        if (currentAttempt < effectiveMessage.maxRetries) {
          // Retry with exponential backoff
          const delaySeconds = calculateBackoffDelay(currentAttempt)
          const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString()

          // Record the failed attempt
          await recordDelivery(orm, {
            ...deliveryValues,
            status: 'pending',
            nextRetryAt,
            responseStatus: result.status,
            responseBody: result.body,
          })

          // Retry the message using Cloudflare Queue's native retry mechanism
          msg.retry({ delaySeconds })
        } else {
          // Max retries exhausted — mark as 'failed'
          // Dead-letter BEFORE acking so exhausted deliveries stay recoverable
          // via admin redrive; if persistence fails, retry instead of silently
          // losing the message.
          await finalizeFailedDelivery(
            orm,
            env,
            msg,
            { ...deliveryValues, responseStatus: result.status, responseBody: result.body },
            message,
            `Delivery exhausted after ${currentAttempt} attempts: HTTP ${result.status} ${result.body}`.slice(
              0,
              2000
            )
          )

          logger.error('webhook_delivery_exhausted', {
            webhookId: message.webhookId,
            eventId: message.eventPayload.id,
            attempts: currentAttempt,
            status: result.status,
          })
        }
      }
    } catch (error) {
      // Unexpected error during processing (poison message path).
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('webhook_queue_processing_failed', {
        error: errorMessage,
      })

      const attempts = (msg.attempts || 0) + 1
      if (attempts >= QUEUE_MAX_RETRIES) {
        // Retry budget exhausted: persist to dead_deliveries, and ack only once
        // the row is stored. Acking an unpersisted message would drop the only
        // copy of the payload with no recoverable record during a D1 outage, so
        // the write failure re-queues on the same gate finalizeFailedDelivery uses.
        const persisted = await recordDeadDelivery(env.DB, {
          payload: message,
          error: errorMessage.slice(0, 2000),
          attempts,
        })
        if (!persisted) {
          logger.error('webhook_delivery_dead_letter_persist_failed', {
            webhookId: message.webhookId,
            eventId: message.eventPayload?.id,
            attempts,
          })
          msg.retry({ delaySeconds: DEAD_LETTER_PERSIST_RETRY_DELAY_SECONDS })
          return
        }
        msg.ack()
        logger.error('webhook_delivery_dead_lettered', {
          webhookId: message.webhookId,
          eventId: message.eventPayload?.id,
          attempts,
        })
      } else {
        // Retry with exponential backoff — never an immediate re-delivery.
        msg.retry({ delaySeconds: calculateBackoffDelay(attempts) })
      }
    }
  })
}
