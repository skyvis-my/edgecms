/**
 * Webhook queue consumer for EdgeCMS.
 *
 * Processes batches of webhook delivery messages from Cloudflare Queues,
 * delivers HTTP POST requests with HMAC signatures, tracks delivery attempts,
 * and implements exponential backoff retry logic.
 */

import { drizzle } from 'drizzle-orm/d1'
import { and, eq, isNull } from 'drizzle-orm'
import { webhooks, webhookDeliveries } from '@/database/schema/webhooks.schema'
import type { Env } from '@/env'
import type { Database } from '@/database/db'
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
import { webhooksRepository } from './webhooks.repository'
import { incrementMetric } from '@/observability/metrics'
import {
  calculateBackoffDelay,
  MAX_RETRY_AFTER_SECONDS,
  readResponseBodyCapped,
  signSerializedPayload,
} from './webhook-delivery.service'
import { stripReservedWebhookHeaders } from './webhooks.service'

/**
 * Backoff with +/-15% jitter so a fleet of failing receivers does not retry
 * in lockstep (thundering herd against a recovering endpoint). Jitter is
 * applied to the exponential component ONLY; the Retry-After floor is
 * applied last (capped), so a throttling receiver is never re-hit earlier
 * than it asked (W5-07 P3: jitter-after-floor could undershoot by 15%).
 */
function jitteredBackoffDelay(attempt: number, retryAfterSeconds?: number): number {
  const jittered = Math.max(1, Math.round(calculateBackoffDelay(attempt) * (0.85 + Math.random() * 0.3)))
  if (retryAfterSeconds === undefined || !Number.isFinite(retryAfterSeconds)) {
    return jittered
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(jittered, Math.ceil(retryAfterSeconds)))
}

/**
 * Delivery-side retry budget enforced by this consumer (the policy that decides
 * when a webhook_deliveries row is exhausted and must be dead-lettered).
 * Kept distinct from PLATFORM_QUEUE_MAX_RETRIES: both ride the same
 * `msg.attempts` counter, but this one is code policy (also lowered per
 * webhook by clampRetryMaxRetries) while the platform ceiling is deploy
 * config. The drift test pins QUEUE_MAX_RETRIES <= PLATFORM_QUEUE_MAX_RETRIES.
 */
// 3 attempts (was 5): each failed delivery costs queue ops + D1 writes per
// attempt; 5 spanned ~400s of backoff, 3 spans ~40s. Dead-letter + redrive
// recovers longer outages. Platform ceiling (5) stays as backstop.
export const QUEUE_MAX_RETRIES = 3

/**
 * Platform retry ceiling: the `max_retries` value configured in EVERY
 * [[queues.consumers]] block of apps/api/wrangler.toml.
 *
 * Cloudflare Queues semantics (developers.cloudflare.com/queues/):
 * - `Message.attempts` is "the number of times the consumer has attempted to
 *   process this message. Starts at 1."
 * - `max_retries` counts RETRIES after the initial delivery, so the platform
 *   makes at most max_retries + 1 deliveries. msg.retry() on the last one does
 *   not re-queue — the message is routed to the configured dead_letter_queue.
 * - The DLQs (edgecms-webhook-dlq*) have NO consumer attached, so a message
 *   routed there is invisible to dead_deliveries, GET /dead-letter and
 *   redrive — effectively lost.
 *
 * Pinned against wrangler.toml by
 * src/tests/webhooks/queue-consumer-wrangler-drift.test.ts. If the wrangler
 * value changes, this constant must change with it.
 */
export const PLATFORM_QUEUE_MAX_RETRIES = 5

/**
 * The attempts value of the FINAL delivery the platform will make before it
 * routes a retried message to the dead_letter_queue: attempts start at 1 and
 * max_retries counts deliveries AFTER the first.
 */
export const LAST_PLATFORM_DELIVERY_ATTEMPTS = PLATFORM_QUEUE_MAX_RETRIES + 1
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
    // Per-message isolation: one poison message rejecting must not abort
    // its chunk mates (Promise.all rejects fast and strands in-flight
    // siblings unawaited). Settle every item, log rejections with the
    // item index, and let the platform redeliver only the unacked ones.
    const settled = await Promise.allSettled(
      items.slice(i, i + concurrency).map((item) => fn(item))
    )
    settled.forEach((result, offset) => {
      if (result.status === 'rejected') {
        logger.error('webhook_queue_message_processing_rejected', {
          batchIndex: i + offset,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
        incrementMetric('webhook_queue_message_rejected_total')
      }
    })
  }
}

function clampRetryMaxRetries(value: number): number {
  // Lowers the delivery-side budget only. It can never lower the platform
  // ceiling: a per-webhook value above PLATFORM_QUEUE_MAX_RETRIES would
  // promise redeliveries the queue will not make (pinned by the drift test).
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
 * Find the ledger entry for one logical delivery.
 */
async function findExistingDelivery(
  orm: ReturnType<typeof drizzle>,
  eventId: string,
  webhookId: string
): Promise<DeliveryRow | undefined> {
  const rows = await orm
    .select()
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.eventId, eventId), eq(webhookDeliveries.webhookId, webhookId)))
    .limit(1)
    .all()
  return rows[0]?.status ? rows[0] : undefined
}

/**
 * Store the result only while this attempt still owns the claim.
 */
async function recordDelivery(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues
): Promise<void> {
  const recorded = await updateDeliveryRow(orm, values, { ...values, status: 'in_flight' })
  if (!recorded) throw new Error('Webhook delivery claim changed before its result was stored')
}

/**
 * Compare the previous claim before updating so concurrent workers cannot
 * both take over a pending row or replace a newer attempt's result.
 */
async function updateDeliveryRow(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues,
  previous: Pick<DeliveryRow, 'status' | 'lastAttemptAt' | 'attempts'>
): Promise<boolean> {
  const result = await orm
    .update(webhookDeliveries)
    // payload/eventType omitted: every insert path stores them at claim time
    // and they are immutable across attempts — rewriting them per attempt
    // billed full-JSON row writes for zero change. Identity columns stay.
    .set({
      eventId: values.eventId,
      webhookId: values.webhookId,
      status: values.status,
      attempts: values.attempts,
      lastAttemptAt: values.lastAttemptAt,
      nextRetryAt: values.nextRetryAt,
      responseStatus: values.responseStatus,
      responseBody: values.responseBody,
    })
    .where(
      and(
        eq(webhookDeliveries.eventId, values.eventId),
        eq(webhookDeliveries.webhookId, values.webhookId),
        eq(webhookDeliveries.status, previous.status),
        eq(webhookDeliveries.attempts, previous.attempts),
        previous.lastAttemptAt === null
          ? isNull(webhookDeliveries.lastAttemptAt)
          : eq(webhookDeliveries.lastAttemptAt, previous.lastAttemptAt)
      )
    )
  return result.meta.changes > 0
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
 * the outbound POST. The pre-POST write shrinks the duplicate window: the
 * terminal status used to be recorded only AFTER the request, so an eviction
 * between the POST and the write redelivered straight into a second live POST.
 *
 * The claim rides the existing UNIQUE(event_id, webhook_id) index — insert if
 * absent (atomic), otherwise re-lease the row — and the attempt number lives in
 * `attempts`, so one row tracks one logical delivery across queue redeliveries.
 *
 * Honest bounds (this is NOT exactly-once): while a live in_flight row is
 * younger than its lease (retryTimeout + IN_FLIGHT_LEASE_GRACE_MS, see
 * isInFlightLive) redeliveries defer. Once the lease expires, the next
 * redelivery RE-CLAIMS the row and fires the POST again (resolveExisting ->
 * claim -> deliverWebhook). If the original request had actually reached the
 * endpoint before its worker died, that re-POST is a duplicate. The
 * expired-claim takeover is a deliberate liveness tradeoff: without it, a
 * worker evicted between POST and result write would wedge the delivery
 * forever, and a permanently stuck webhook is worse than a rare duplicate
 * POST inside the window. Receivers dedupe on the stable x-request-id / event id.
 */
async function claimDelivery(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues,
  leaseMs: number
): Promise<DeliveryClaim> {
  const resolveExisting = async (existing: DeliveryRow): Promise<DeliveryClaim> => {
    if (existing.status === 'delivered') return 'already-delivered'
    if (existing.status === 'in_flight' && isInFlightLive(existing, leaseMs)) return 'in-flight'
    return (await updateDeliveryRow(orm, values, existing)) ? 'claimed' : 'in-flight'
  }

  const existing = await findExistingDelivery(orm, values.eventId, values.webhookId)
  if (existing) return resolveExisting(existing)

  try {
    await orm.insert(webhookDeliveries).values(values)
    return 'claimed'
  } catch (err) {
    if (!isUniqueConstraintViolation(err)) throw err
    const raced = await findExistingDelivery(orm, values.eventId, values.webhookId)
    if (!raced) throw err
    return resolveExisting(raced)
  }
}

/**
 * Persist the terminal record for a message that is about to be acked WITHOUT
 * ever reaching the network.
 *
 * The producer `markSent`s the outbox row as soon as sendBatch returns, so the
 * ack below is the last moment this intent exists anywhere. With no row written,
 * `GET /:webhookId/deliveries` and `summarizeByTenant` stay empty and a dropped
 * event is indistinguishable from "nothing ever changed".
 *
 * When the webhook row is gone (deleted between enqueue and delivery, or an
 * unknown id) the FK on `webhook_deliveries.webhook_id` makes the ledger row
 * impossible, so the event lands in `dead_deliveries` instead — still a row.
 *
 * A failed write is logged and metriced rather than thrown: throwing would hand
 * a deterministic refusal to the poison-message `catch` and turn a single drop
 * into QUEUE_MAX_RETRIES pointless redeliveries.
 */
async function recordValidationDrop(
  orm: Database,
  env: Env,
  message: WebhookQueueMessage,
  webhook: { tenantId: string } | undefined,
  reason: 'malformed_scope' | 'scope_mismatch' | 'invalid_destination',
  detail: string,
  attempts: number
): Promise<void> {
  const eventId = message.eventPayload?.id ?? ''
  if (webhook && eventId) {
    try {
      await webhooksRepository.recordRefusedDelivery(orm, {
        webhookId: message.webhookId,
        eventId,
        eventType: message.eventPayload.event,
        payload: message.eventPayload as unknown as Record<string, unknown>,
        reason: detail,
        attempts,
      })
      return
    } catch (error) {
      logger.warn('webhook_delivery_ledger_write_failed', {
        reason,
        webhookId: message.webhookId,
        eventId,
        error: error instanceof Error ? error.message : String(error),
      })
      incrementMetric('webhook_delivery_ledger_write_failed_total', { reason })
      return
    }
  }

  const persisted = await recordDeadDelivery(env.DB, {
    payload: message,
    error: detail,
    attempts,
  })
  if (!persisted) {
    logger.warn('webhook_delivery_ledger_write_failed', {
      reason,
      webhookId: message.webhookId,
      eventId,
      sink: 'dead_deliveries',
    })
    incrementMetric('webhook_delivery_ledger_write_failed_total', { reason })
  }
}

type RetryGateOptions = {
  /** Delay for msg.retry() when the platform will honor one more delivery. */
  delaySeconds: number
  /**
   * True when this consumer's own budget (QUEUE_MAX_RETRIES / the per-webhook
   * maxRetries) is spent and the message must be finalized on THIS delivery,
   * even though the platform would still redeliver.
   */
  terminal: boolean
  /**
   * Optional durable ledger write run BEFORE the dead-letter insert when the
   * gate decides to finalize (e.g. flipping the claim row to 'failed').
   * Throws propagate to the poison-message catch, same as before.
   */
  onTerminalLedger?: () => Promise<void>
}

/**
 * THE single retry-budget gate: every msg.retry() call site in this consumer
 * routes through here, so "will the platform actually redeliver this message?"
 * is answered in exactly one place.
 *
 * Contract (Cloudflare semantics documented on PLATFORM_QUEUE_MAX_RETRIES):
 * - attempts < LAST_PLATFORM_DELIVERY_ATTEMPTS: a retry is honored; the message
 *   is re-queued with the requested delay unless opts.terminal says this
 *   consumer's own budget is already spent, in which case we finalize now.
 * - attempts >= LAST_PLATFORM_DELIVERY_ATTEMPTS (final delivery): msg.retry()
 *   would NOT re-queue — the platform routes the message to the
 *   dead_letter_queue, which has no consumer, so the payload would leave with
 *   no operator-visible trace. The gate therefore persists the dead delivery
 *   FIRST and acks ONLY after the row is stored (never ack before the durable
 *   row exists). If that write fails on the final delivery there is no honest
 *   retry left — the gate logs webhook_delivery_dead_letter_payload_lost and
 *   calls neither ack() nor retry(), instead pretending a redelivery that the
 *   platform will not perform.
 */
async function retryOrDeadLetter(
  env: Env,
  msg: Message<WebhookQueueMessage>,
  message: WebhookQueueMessage,
  error: string,
  opts: RetryGateOptions
): Promise<void> {
  const attempts = Math.max(1, msg.attempts)
  const willBeRedelivered = attempts < LAST_PLATFORM_DELIVERY_ATTEMPTS

  if (!opts.terminal && willBeRedelivered) {
    msg.retry({ delaySeconds: opts.delaySeconds })
    return
  }

  if (opts.onTerminalLedger) await opts.onTerminalLedger()

  const persisted = await recordDeadDelivery(env.DB, {
    payload: message,
    error: error.slice(0, 2000),
    attempts,
  })

  if (persisted) {
    msg.ack()
    logger.error('webhook_delivery_dead_lettered', {
      webhookId: message.webhookId,
      eventId: message.eventPayload?.id,
      attempts,
    })
    return
  }

  if (willBeRedelivered) {
    // Dead-letter write failed, but the platform WILL redeliver: keep the
    // payload alive instead of acking an unpersisted message, and try the
    // durable write again on the next delivery.
    logger.warn('webhook_delivery_dead_letter_persist_failed', {
      webhookId: message.webhookId,
      eventId: message.eventPayload?.id,
      attempts,
    })
    msg.retry({ delaySeconds: DEAD_LETTER_PERSIST_RETRY_DELAY_SECONDS })
    return
  }

  // Final platform delivery AND the durable write failed. retry() is a lie
  // here (the message goes to the unconsumed DLQ) and ack() would certify a
  // dead_deliveries row that does not exist. Neither is called; the loss is
  // logged plainly so the operator knows what vanished.
  logger.error('webhook_delivery_dead_letter_payload_lost', {
    webhookId: message.webhookId,
    eventId: message.eventPayload?.id,
    attempts,
    detail:
      'dead_deliveries write failed on the final platform delivery; the queue message will not be redelivered and its payload is unrecoverable (no consumer is attached to the dead_letter_queue)',
  })
}

/**
 * Terminal accounting for a delivery that will not be attempted again: mark the
 * row 'failed', persist to dead_deliveries, and only ack once the dead row is
 * safely stored, so exhaustion is never silently dropped. The final-platform-
 * delivery decision and the honest loss log when D1 cannot store the row live
 * in retryOrDeadLetter — this is one of its call sites, not the gate itself.
 */
async function finalizeFailedDelivery(
  orm: ReturnType<typeof drizzle>,
  env: Env,
  msg: Message<WebhookQueueMessage>,
  values: DeliveryValues,
  message: WebhookQueueMessage,
  error: string
): Promise<void> {
  await retryOrDeadLetter(env, msg, message, error, {
    delaySeconds: DEAD_LETTER_PERSIST_RETRY_DELAY_SECONDS,
    terminal: true,
    onTerminalLedger: () =>
      recordDelivery(orm, { ...values, status: 'failed', nextRetryAt: null }),
  })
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
 * Naming honesty: the originating HTTP request's trace id reaches the queue
 * through `event.data.metadata.requestId` (engine.ts:913), which the producer
 * now carries as `originRequestId` so the traceparent continues the inbound
 * trace. `x-request-id` stays anchored on the per-event correlation id:
 * several events from one bulk request share a request id, and anchoring
 * dedup identity on it would collapse distinct deliveries at receivers.
 */
function buildOutboundTraceHeaders(message: WebhookQueueMessage): Record<string, string> {
  const candidate = (message.correlationId ?? message.eventPayload?.id ?? '').trim()
  const correlationId = isValidInboundRequestId(candidate) ? candidate : undefined
  const deliveryAttemptId = crypto.randomUUID()
  const stableCorrelationId = correlationId ?? deliveryAttemptId
  // Trace continuity anchors on the originating request id when the producer
  // propagated one (originRequestId); x-request-id stays the per-event
  // correlation id so receiver-side dedup never collapses distinct events
  // from one bulk request. Legacy messages carry the request id in
  // correlationId itself, which keeps both headers on the same value.
  const originCandidate = (message.originRequestId ?? '').trim()
  const originRequestId = isValidInboundRequestId(originCandidate) ? originCandidate : undefined
  const traceSource = originRequestId ?? stableCorrelationId
  return {
    'x-request-id': stableCorrelationId,
    'x-webhook-delivery-id': deliveryAttemptId,
    traceparent: buildTraceparent(traceSource),
    ...(originRequestId ? { 'x-edgecms-origin-request-id': originRequestId } : {}),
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
  retryAfterSeconds?: number
}> {
  try {
    const serializedBody = JSON.stringify(message.eventPayload)
    const signingHeaders = await signSerializedPayload(
      message.webhookSecret ?? '',
      serializedBody
    )

    if (message.dryRun) {
      return {
        success: true,
        status: 204,
        body: 'Dry-run delivery: signed payload validated without outbound fetch.',
      }
    }

    // Build headers. Webhook-configured headers go first (reserved owned
    // names stripped); the fixed content headers and the trace headers
    // (delivery correlation id, stable across retries via the queue message
    // body) then override anything they carried, and the computed HMAC is
    // merged last — a webhook row can never replace a header the delivery
    // relies on.
    const traceHeaders = buildOutboundTraceHeaders(message)
    const headers: Record<string, string> = {
      ...stripReservedWebhookHeaders(message.webhookHeaders),
      'Content-Type': 'application/json',
      'User-Agent': 'EdgeCMS-Webhooks/1.0',
      ...traceHeaders,
      ...signingHeaders,
    }

    // Make HTTP POST request with timeout. Redirects are refused: following
    // them would bypass the SSRF destination validation applied to webhookUrl.
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), message.timeout * 1000)
    // The timeout covers the body read as well as the headers: clearing it
    // when fetch resolves would let a slow-drip receiver hold the consumer
    // slot indefinitely after the response started.
    let response: Response
    let truncatedBody = ''
    try {
      response = await fetch(message.webhookUrl, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: controller.signal,
        redirect: 'manual',
      })

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined)
        return {
          success: false,
          status: response.status,
          body: `Delivery refused: webhook endpoint returned redirect (${response.status}); redirects are not followed`,
        }
      }

      // Read response body with a hard cap: streaming stops at 10K stored
      // chars so an oversized response cannot buffer unbounded in memory.
      truncatedBody = await readResponseBodyCapped(response, 10240)
    } finally {
      clearTimeout(timeoutId)
    }

    // Honor a receiver-supplied Retry-After (delta-seconds form only; the
    // HTTP-date form is not parsed) as the floor for the next retry delay.
    const retryAfterHeader = response.headers.get('retry-after')?.trim() ?? ''
    const retryAfterSeconds =
      retryAfterHeader !== '' && /^\d+$/.test(retryAfterHeader)
        ? Number.parseInt(retryAfterHeader, 10)
        : undefined

    return {
      success: response.ok,
      status: response.status,
      body: truncatedBody,
      retryAfterSeconds,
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
      const dropAttempts = Math.max(1, msg.attempts)
      if (eventScope === null) {
        logger.warn('webhook_delivery_malformed_scope_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          messageTenantId: message.tenantId,
        })
        await recordValidationDrop(
          orm,
          env,
          message,
          webhook,
          'malformed_scope',
          'Webhook delivery refused: malformed event tenant scope (metadata.syncChannel missing); delivery dropped without an outbound request',
          dropAttempts
        )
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
        await recordValidationDrop(
          orm,
          env,
          message,
          webhook,
          'scope_mismatch',
          webhook
            ? `Webhook delivery refused: tenant scope mismatch or webhook disabled (webhook tenant ${webhook.tenantId}, event scope ${eventScope}, enabled ${webhook.enabled}); delivery dropped without an outbound request`
            : `Webhook delivery refused: unknown or disabled webhook ${message.webhookId} for event scope ${eventScope}; delivery dropped without an outbound request`,
          dropAttempts
        )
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
        await recordValidationDrop(
          orm,
          env,
          message,
          webhook,
          'invalid_destination',
          `Webhook delivery refused: invalid destination - ${destinationValidation.error}`,
          dropAttempts
        )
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
      // queue at-least-once redelivery — including a worker evicted between the
      // request and the result write — does not immediately fire a second live
      // POST. Inside the lease, redeliveries defer; once the lease (timeout +
      // grace) expires the row is re-claimed and re-POSTed. That is the
      // accepted duplicate window described on claimDelivery — not a guarantee
      // of exactly-once.
      const currentAttempt = Math.max(1, msg.attempts)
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
        // Defers spend the same msg.attempts budget as failed POSTs without
        // ever making a request, so this branch must go through the shared
        // retry-budget gate: on the final platform delivery a retry would
        // silently route the message to the unconsumed DLQ, so the gate
        // persists a dead_deliveries row and acks instead.
        await retryOrDeadLetter(
          env,
          msg,
          message,
          `Delivery deferred on attempt ${currentAttempt}: another attempt held the in-flight claim for webhook ${message.webhookId} event ${message.eventPayload.id}; no outbound request was made before the retry budget ended`,
          { delaySeconds: IN_FLIGHT_DEFER_DELAY_SECONDS, terminal: false }
        )
        return
      }

      // Attempt delivery
      const result = await deliverWebhook(effectiveMessage)

      if (result.success) {
        // Delivery succeeded — record as 'delivered'. If the ledger write
        // fails, the receiver ALREADY has the event: ack-and-log instead of
        // throwing into the retry gate, which would redeliver (duplicate
        // POST after lease expiry) and eventually dead-letter a webhook
        // that actually delivered. The ledger gap stays visible via log +
        // metric; the outbox row was already settled at queue-send time.
        try {
          await recordDelivery(orm, {
            ...deliveryValues,
            status: 'delivered',
            responseStatus: result.status,
            responseBody: result.body,
          })
        } catch (recordError) {
          incrementMetric('webhook_delivery_record_failed_after_success_total')
          logger.error('webhook_delivery_record_failed_after_success', {
            webhookId: message.webhookId,
            eventId: message.eventPayload.id,
            error: recordError instanceof Error ? recordError.message : String(recordError),
          })
        }

        // Acknowledge the message to remove it from the queue
        msg.ack()
      } else {
        // Delivery failed. Permanent failures — redirects we refuse to
        // follow and 4xx client errors other than 408/429 — will never
        // succeed on retry, so they finalize now instead of burning the
        // retry budget; everything else (5xx, 408, 429, network status 0)
        // retries with jittered exponential backoff honoring Retry-After.
        const permanentFailure =
          (result.status >= 300 && result.status < 400) ||
          (result.status >= 400 && result.status < 500 && result.status !== 408 && result.status !== 429)
        if (currentAttempt < effectiveMessage.maxRetries && !permanentFailure) {
          const delaySeconds = jitteredBackoffDelay(currentAttempt, result.retryAfterSeconds)
          const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString()

          // Record the failed attempt. A ledger failure here must not
          // skip the retry below — the receiver never succeeded, so
          // re-POSTing on redelivery is the correct outcome regardless.
          try {
            await recordDelivery(orm, {
              ...deliveryValues,
              status: 'pending',
              nextRetryAt,
              responseStatus: result.status,
              responseBody: result.body,
            })
          } catch (recordError) {
            incrementMetric('webhook_delivery_record_failed_total')
            logger.error('webhook_delivery_record_failed', {
              webhookId: message.webhookId,
              eventId: message.eventPayload.id,
              error: recordError instanceof Error ? recordError.message : String(recordError),
            })
          }

          // Retry the message through the shared budget gate. With today's
          // constants maxRetries <= QUEUE_MAX_RETRIES < the final platform
          // delivery, so this always msg.retry()s with the native queue
          // mechanism; the gate keeps that honest if either ceiling changes
          // (defensively finalizing with a 'failed' ledger flip otherwise).
          await retryOrDeadLetter(
            env,
            msg,
            message,
            `Delivery failed on the last queue delivery: HTTP ${result.status} ${result.body}`,
            {
              delaySeconds,
              terminal: false,
              onTerminalLedger: () =>
                recordDelivery(orm, {
                  ...deliveryValues,
                  status: 'failed',
                  nextRetryAt: null,
                  responseStatus: result.status,
                  responseBody: result.body,
                }),
            }
          )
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

      const attempts = Math.max(1, msg.attempts)
      // Shared budget gate: code-side exhaustion (attempts >= QUEUE_MAX_RETRIES)
      // dead-letters on THIS delivery; below it a retry is issued only while the
      // platform will actually redeliver. Persist-before-ack and the honest
      // final-delivery loss log live in retryOrDeadLetter.
      await retryOrDeadLetter(env, msg, message, errorMessage, {
        delaySeconds: jitteredBackoffDelay(attempts),
        terminal: attempts >= QUEUE_MAX_RETRIES,
      })
    }
  })
}
