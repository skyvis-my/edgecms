
import { drizzle } from 'drizzle-orm/d1'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { webhooks, webhookDeliveries } from '@/database/schema/webhooks.schema'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { createTraceparentHeader } from '@/observability/tracing'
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
import {
  calculateJitteredBackoffDelay,
  readResponseBodyCapped,
  signSerializedPayload,
} from './webhook-delivery.service'
import { stripReservedWebhookHeaders } from './webhooks.service'

// 3 attempts (was 5): each failed delivery costs queue ops + D1 writes per
// attempt; dead-letter + redrive recovers longer outages.
const QUEUE_MAX_RETRIES = 3
// Platform ceiling (wrangler max_retries=5 in every env): attempts start at
// 1 and max_retries counts deliveries AFTER the first, so the final platform
// delivery is attempts=6. retry() there routes to the unconsumed
// dead_letter_queue — terminal paths must persist-then-ack instead.
const PLATFORM_QUEUE_MAX_RETRIES = 5
const LAST_PLATFORM_DELIVERY_ATTEMPTS = PLATFORM_QUEUE_MAX_RETRIES + 1
const MIN_WEBHOOK_TIMEOUT_SECONDS = 5
const MAX_WEBHOOK_TIMEOUT_SECONDS = 120
const WEBHOOK_CONSUMER_CONCURRENCY = 5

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
    const row = rows[0]
    // A row whose ids do not match the WHERE is not this delivery row
    // (defends against drivers/fakes that ignore the predicate).
    return row && row.eventId === eventId && row.webhookId === webhookId ? row : undefined
  } catch {
    return undefined
  }
}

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
  }
}

const IN_FLIGHT_LEASE_GRACE_MS = 30_000
const IN_FLIGHT_DEFER_DELAY_SECONDS = 30

/**
 * A claim is live while younger than the owning attempt's worst-case
 * duration: its HTTP timeout plus grace.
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
 * CAS-update the delivery row only while it still matches `previous`
 * (status/attempts/lastAttemptAt), so concurrent workers cannot both take
 * over a pending row or clobber a newer attempt's result. Returns false when
 * the row changed under us. Access mirrors recordDelivery's tolerant chain
 * handling; the driver-reported `meta.changes` count is decisive and a
 * missing/non-numeric count fails CLOSED (MAIN parity): optimistic
 * acceptance would let two workers both believe they own the claim on
 * any driver that reports no change count. Real D1 always reports.
 */
async function updateDeliveryRow(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues,
  previous: Pick<DeliveryRow, 'status' | 'attempts' | 'lastAttemptAt'>
): Promise<boolean> {
  const updateFn = (orm as unknown as { update?: unknown }).update
  if (typeof updateFn !== 'function') return false
  const chain = (
    updateFn as (table: typeof webhookDeliveries) => {
      set: (v: Record<string, unknown>) => unknown
    }
  )(webhookDeliveries).set({
    // eventId/webhookId repeat the WHERE predicates (no-op values); including
    // them keeps the SET self-describing for chain-style drivers.
    eventId: values.eventId,
    webhookId: values.webhookId,
    // payload/eventType omitted: stored at claim time, immutable across
    // attempts — rewriting them billed full-JSON row writes per attempt.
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
  const condition = and(
    eq(webhookDeliveries.eventId, values.eventId),
    eq(webhookDeliveries.webhookId, values.webhookId),
    eq(webhookDeliveries.status, previous.status),
    eq(webhookDeliveries.attempts, previous.attempts),
    previous.lastAttemptAt === null
      ? isNull(webhookDeliveries.lastAttemptAt)
      : eq(webhookDeliveries.lastAttemptAt, previous.lastAttemptAt)
  )
  let result: unknown
  if (chain && typeof chain.where === 'function') {
    result = await chain.where(condition)
  } else if (chain && typeof chain.run === 'function') {
    result = await chain.run()
  } else {
    result = await chain
  }
  const changes = (result as { meta?: { changes?: unknown } } | null)?.meta?.changes
  return typeof changes === 'number' && changes > 0
}

/**
 * H2/W2a (MAIN parity): atomically take ownership of one (eventId, webhookId)
 * delivery BEFORE the outbound POST, riding the UNIQUE(event_id, webhook_id)
 * index. While a live in_flight claim is younger than its lease (webhook
 * timeout + grace) redeliveries defer; after expiry the row is re-claimed.
 * This shrinks — does not eliminate — the duplicate window (a worker evicted
 * between POST and result write can still re-POST after lease takeover);
 * receivers dedupe on the stable event id / x-request-id.
 */
async function claimDelivery(
  orm: ReturnType<typeof drizzle>,
  loadExisting: (eventId: string, webhookId: string) => Promise<DeliveryRow | undefined>,
  values: DeliveryValues,
  leaseMs: number
): Promise<DeliveryClaim> {
  const resolveExisting = async (existing: DeliveryRow): Promise<DeliveryClaim> => {
    if (existing.status === 'delivered') return 'already-delivered'
    if (existing.status === 'in_flight' && isInFlightLive(existing, leaseMs)) return 'in-flight'
    return (await updateDeliveryRow(orm, values, existing)) ? 'claimed' : 'in-flight'
  }

  const existing = await loadExisting(values.eventId, values.webhookId)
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
 * Store the terminal result only while this attempt still owns the claim.
 */
async function recordClaimedDelivery(
  orm: ReturnType<typeof drizzle>,
  values: DeliveryValues,
  previous: Pick<DeliveryRow, 'status' | 'attempts' | 'lastAttemptAt'>
): Promise<void> {
  const recorded = await updateDeliveryRow(orm, values, previous)
  if (!recorded) throw new Error('Webhook delivery claim changed before its result was stored')
}

type DeliveryResult = {
  success: boolean
  status: number
  body: string
  retryAfterSeconds?: number
}

/**
 * Permanent-failure classification for delivery outcomes: redirects we
 * refuse to follow and 4xx client errors other than 408/429 will never
 * succeed on retry, so they finalize immediately instead of burning the
 * retry budget. 5xx, 408, 429, and network failures (status 0) retry.
 */
function isPermanentDeliveryFailure(status: number): boolean {
  return (
    (status >= 300 && status < 400) ||
    (status >= 400 && status < 500 && status !== 408 && status !== 429)
  )
}

function buildOutboundTraceHeaders(message: WebhookQueueMessage): Record<string, string> {
  const candidate = (message.correlationId ?? message.eventPayload?.id ?? '').trim()
  const correlationId = candidate && candidate.length <= 64 ? candidate : undefined
  const originCandidate = (message.originRequestId ?? '').trim()
  const originRequestId =
    originCandidate && originCandidate.length <= 64 ? originCandidate : undefined
  if (!correlationId && !originRequestId) return {}
  const headers: Record<string, string> = {}
  if (correlationId) headers['x-request-id'] = correlationId
  headers['traceparent'] = createTraceparentHeader(originRequestId ?? correlationId!)
  if (originRequestId) headers['x-edgecms-origin-request-id'] = originRequestId
  return headers
}

function parseRetryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('retry-after')?.trim() ?? ''
  if (raw === '' || !/^\d+$/.test(raw)) return undefined
  return Number.parseInt(raw, 10)
}

async function deliverWebhook(message: WebhookQueueMessage): Promise<DeliveryResult> {
  try {
    const serializedBody = JSON.stringify(message.eventPayload)
    const signingHeaders = await signSerializedPayload(message.webhookSecret ?? '', serializedBody)

    if (message.dryRun) {
      return {
        success: true,
        status: 204,
        body: 'Dry-run delivery: signed payload validated without outbound fetch.',
      }
    }

    // Webhook-configured headers go first (reserved owned names stripped);
    // owned content/trace headers override them and the computed HMAC is
    // merged last, so a webhook row can never replace a header the
    // delivery relies on (e.g. a spoofed content-type or correlation id).
    const headers: Record<string, string> = {
      ...stripReservedWebhookHeaders(message.webhookHeaders),
      'Content-Type': 'application/json',
      'User-Agent': 'EdgeCMS-Webhooks/1.0',
      ...buildOutboundTraceHeaders(message),
      ...signingHeaders,
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), message.timeout * 1000)
    // The timeout covers the body read as well as the headers: clearing it
    // when fetch resolves would let a slow-drip receiver hold the consumer
    // slot indefinitely after the response started (MAIN parity, W4-07).
    let response: Response
    let truncatedBody = ''
    try {
      response = await fetch(message.webhookUrl, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: controller.signal,
        // Redirects are refused: following them would bypass the SSRF
        // destination validation applied to webhookUrl.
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

    return {
      success: response.ok,
      status: response.status,
      body: truncatedBody,
      retryAfterSeconds: parseRetryAfterSeconds(response),
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    return {
      success: false,
      status: 0,
      body: `Delivery failed: ${errorMessage}`,
    }
  }
}

type WebhookRow = typeof webhooks.$inferSelect

type BatchCaches = {
  webhooks: Map<string, Promise<WebhookRow | undefined>>
  deliveries: Map<string, Promise<DeliveryRow | undefined>>
}

type QueueContext = {
  orm: ReturnType<typeof drizzle>
  env: Env
  caches: BatchCaches
  loadWebhook: (webhookId: string) => Promise<WebhookRow | undefined>
  loadExistingDelivery: (eventId: string, webhookId: string) => Promise<DeliveryRow | undefined>
}

type DeliveryPlan =
  | { outcome: 'drop' }
  | { outcome: 'deliver'; effective: WebhookQueueMessage }

function deliveryCacheKey(webhookId: string, eventId: string): string {
  return `${webhookId}:${eventId}`
}

function createWebhookLoader(
  orm: ReturnType<typeof drizzle>,
  cache: Map<string, Promise<WebhookRow | undefined>>
): (webhookId: string) => Promise<WebhookRow | undefined> {
  return (webhookId) => {
    let pending = cache.get(webhookId)
    if (!pending) {
      pending = (async () => {
        try {
          const rows = await orm
            .select()
            .from(webhooks)
            .where(eq(webhooks.id, webhookId))
            .limit(1)
            .all()
          return rows[0]
        } catch {
          return undefined
        }
      })()
      cache.set(webhookId, pending)
    }
    return pending
  }
}

function createDeliveryLoader(
  orm: ReturnType<typeof drizzle>,
  cache: Map<string, Promise<DeliveryRow | undefined>>
): (eventId: string, webhookId: string) => Promise<DeliveryRow | undefined> {
  return (eventId, webhookId) => {
    const key = deliveryCacheKey(webhookId, eventId)
    let pending = cache.get(key)
    if (!pending) {
      pending = findExistingDelivery(orm, eventId, webhookId)
      cache.set(key, pending)
    }
    return pending
  }
}

async function prefetchWebhookRows(
  orm: ReturnType<typeof drizzle>,
  messages: readonly Message<WebhookQueueMessage>[],
  cache: Map<string, Promise<WebhookRow | undefined>>
): Promise<void> {
  const uniqueWebhookIds = Array.from(
    new Set(messages.map((m) => m.body.webhookId).filter(Boolean))
  )
  if (uniqueWebhookIds.length <= 1) {
    return
  }
  try {
    const rows = await orm
      .select()
      .from(webhooks)
      .where(inArray(webhooks.id, uniqueWebhookIds))
      .all()
    for (const row of rows) {
      if (row && row.id) {
        cache.set(row.id, Promise.resolve(row))
      }
    }
  } catch {
  }
}

function seedFoundDeliveryRows(
  rows: readonly DeliveryRow[],
  cache: Map<string, Promise<DeliveryRow | undefined>>
): Set<string> {
  const foundKeys = new Set<string>()
  for (const row of rows) {
    if (row && row.webhookId && row.eventId) {
      const key = deliveryCacheKey(row.webhookId, row.eventId)
      cache.set(key, Promise.resolve(row))
      foundKeys.add(key)
    }
  }
  return foundKeys
}

function seedMissingDeliveryKeys(
  messages: readonly Message<WebhookQueueMessage>[],
  cache: Map<string, Promise<DeliveryRow | undefined>>,
  foundKeys: ReadonlySet<string>
): void {
  for (const msg of messages) {
    const eventId = msg.body.eventPayload?.id
    const webhookId = msg.body.webhookId
    if (eventId && webhookId) {
      const key = deliveryCacheKey(webhookId, eventId)
      if (!foundKeys.has(key)) {
        cache.set(key, Promise.resolve(undefined))
      }
    }
  }
}

async function prefetchDeliveryRows(
  orm: ReturnType<typeof drizzle>,
  messages: readonly Message<WebhookQueueMessage>[],
  cache: Map<string, Promise<DeliveryRow | undefined>>
): Promise<void> {
  const uniqueEventIds = Array.from(
    new Set(messages.map((m) => m.body.eventPayload?.id).filter(Boolean))
  )
  if (uniqueEventIds.length <= 1) {
    return
  }
  try {
    const chain = orm
      .select()
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.eventId, uniqueEventIds)) as unknown as {
      all?: () => Promise<DeliveryRow[]>
    } & PromiseLike<DeliveryRow[]>
    const rows = typeof chain.all === 'function' ? await chain.all() : await chain
    const foundKeys = seedFoundDeliveryRows(rows, cache)
    seedMissingDeliveryKeys(messages, cache, foundKeys)
  } catch {
  }
}

async function planDelivery(
  ctx: QueueContext,
  message: WebhookQueueMessage
): Promise<DeliveryPlan> {
  const webhook = await ctx.loadWebhook(message.webhookId)
  const eventScope = resolveEventTenantScope(message.eventPayload)
  if (eventScope === null) {
    logger.warn('webhook_delivery_malformed_scope_dropped', {
      webhookId: message.webhookId,
      eventId: message.eventPayload.id,
      eventType: message.eventPayload.event,
      messageTenantId: message.tenantId,
    })
    return { outcome: 'drop' }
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
    return { outcome: 'drop' }
  }

  const destinationValidation = validateWebhookDestination(
    webhook.url,
    resolveWebhookDestinationPolicy(ctx.env)
  )
  if (!destinationValidation.valid) {
    logger.warn('webhook_delivery_invalid_destination_dropped', {
      webhookId: message.webhookId,
      eventId: message.eventPayload.id,
      error: destinationValidation.error,
    })
    return { outcome: 'drop' }
  }

  const existingDelivery = await ctx.loadExistingDelivery(
    message.eventPayload.id,
    message.webhookId
  )
  if (existingDelivery && existingDelivery.status === 'delivered') {
    logger.info('webhook_delivery_duplicate_skipped', {
      webhookId: message.webhookId,
      eventId: message.eventPayload.id,
      eventType: message.eventPayload.event,
    })
    return { outcome: 'drop' }
  }

  const effectiveMessage: WebhookQueueMessage = {
    ...message,
    webhookUrl: webhook.url,
    webhookSecret: webhook.secret,
    webhookHeaders: (webhook.headers as Record<string, string> | null | undefined) ?? undefined,
    maxRetries: clampRetryMaxRetries(webhook.retryMaxRetries),
    timeout: clampWebhookTimeoutSeconds(webhook.retryTimeout),
  }

  return { outcome: 'deliver', effective: effectiveMessage }
}

function buildDeliveryRow(
  message: WebhookQueueMessage,
  result: DeliveryResult,
  status: string,
  attempts: number,
  nextRetryAt: string | null
): DeliveryValues {
  return {
    id: crypto.randomUUID(),
    webhookId: message.webhookId,
    eventId: message.eventPayload.id,
    eventType: message.eventPayload.event,
    payload: message.eventPayload as unknown as Record<string, unknown>,
    status,
    attempts,
    lastAttemptAt: new Date().toISOString(),
    nextRetryAt,
    responseStatus: result.status,
    responseBody: result.body,
    createdAt: new Date().toISOString(),
  }
}

async function recordDeliveryOutcome(
  ctx: QueueContext,
  message: WebhookQueueMessage,
  row: DeliveryValues,
  previous: Pick<DeliveryRow, 'status' | 'attempts' | 'lastAttemptAt'>
): Promise<void> {
  await recordClaimedDelivery(ctx.orm, row, previous)
  ctx.caches.deliveries.set(
    deliveryCacheKey(message.webhookId, message.eventPayload.id),
    Promise.resolve(row as unknown as DeliveryRow)
  )
}

async function finalizeDelivery(
  ctx: QueueContext,
  msg: Message<WebhookQueueMessage>,
  message: WebhookQueueMessage,
  effective: WebhookQueueMessage,
  result: DeliveryResult,
  claimValues: DeliveryValues
): Promise<void> {
  const currentAttempt = (msg.attempts || 0) + 1

  if (result.success) {
    await recordDeliveryOutcome(
      ctx,
      message,
      buildDeliveryRow(message, result, 'delivered', currentAttempt, null),
      claimValues
    )
    msg.ack()
    return
  }

  // The platform gate is defensive: with today's constants maxRetries <= 5
  // makes it unreachable, but retry() on the final platform delivery would
  // strand the message in the unconsumed DLQ if either ceiling changes.
  if (
    currentAttempt < effective.maxRetries &&
    !isPermanentDeliveryFailure(result.status) &&
    Math.max(1, msg.attempts) < LAST_PLATFORM_DELIVERY_ATTEMPTS
  ) {
    const delaySeconds = calculateJitteredBackoffDelay(currentAttempt, undefined, undefined, result.retryAfterSeconds)
    const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString()
    await recordDeliveryOutcome(
      ctx,
      message,
      buildDeliveryRow(message, result, 'pending', currentAttempt, nextRetryAt),
      claimValues
    )
    msg.retry({ delaySeconds })
    return
  }

  await recordDeliveryOutcome(
    ctx,
    message,
    buildDeliveryRow(message, result, 'failed', currentAttempt, null),
    claimValues
  )
  msg.ack()

  logger.error('webhook_delivery_exhausted', {
    webhookId: message.webhookId,
    eventId: message.eventPayload.id,
    attempts: currentAttempt,
    status: result.status,
  })
}

async function processQueueMessage(
  msg: Message<WebhookQueueMessage>,
  ctx: QueueContext
): Promise<void> {
  const message = msg.body

  let claimedValues: DeliveryValues | undefined

  try {
    const plan = await planDelivery(ctx, message)
    if (plan.outcome === 'drop') {
      msg.ack()
      return
    }

    // H2/W2a claim (MAIN parity): take ownership BEFORE the POST so a
    // concurrent/duplicate redelivery defers instead of firing a second
    // live POST inside the lease window.
    const currentAttempt = (msg.attempts || 0) + 1
    const claimValues: DeliveryValues = {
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
      ctx.orm,
      ctx.loadExistingDelivery,
      claimValues,
      inFlightLeaseMs(plan.effective.timeout)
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
      if (Math.max(1, msg.attempts || 1) < LAST_PLATFORM_DELIVERY_ATTEMPTS) {
        msg.retry({ delaySeconds: IN_FLIGHT_DEFER_DELAY_SECONDS })
      } else {
        // Final platform delivery: ack without writing — the live owner's
        // in_flight row persists and its attempt (or a post-lease
        // redelivery) records the terminal outcome. MAIN additionally parks
        // a dead_deliveries row; forks have no dead-letter table (ticket 4b).
        logger.error('webhook_delivery_in_flight_deferred_terminal', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          attempt: currentAttempt,
        })
        msg.ack()
      }
      return
    }
    claimedValues = claimValues

    const result = await deliverWebhook(plan.effective)
    await finalizeDelivery(ctx, msg, message, plan.effective, result, claimValues)
  } catch (error) {
    // Poison/processing-error path: bounded retries with jittered backoff,
    // then a terminal persist-before-ack. An unbounded immediate retry()
    // here re-POSTs after transient post-delivery failures and, on the final
    // platform delivery, strands the payload in the unconsumed DLQ.
    const errorMessage = error instanceof Error ? error.message : String(error)
    const attempts = Math.max(1, msg.attempts || 1)
    logger.error('webhook_queue_processing_failed', {
      webhookId: message.webhookId,
      eventId: message.eventPayload?.id,
      attempts,
      error: errorMessage,
    })

    if (attempts < QUEUE_MAX_RETRIES && attempts < LAST_PLATFORM_DELIVERY_ATTEMPTS) {
      msg.retry({ delaySeconds: calculateJitteredBackoffDelay(attempts) })
      return
    }

    try {
      const failedRow = buildDeliveryRow(
        message,
        { success: false, status: 0, body: `Delivery failed: ${errorMessage}` },
        'failed',
        attempts,
        null,
      )
      if (claimedValues) {
        await recordDeliveryOutcome(ctx, message, failedRow, claimedValues)
      } else {
        await recordDelivery(ctx.orm, failedRow)
        ctx.caches.deliveries.set(
          deliveryCacheKey(message.webhookId, message.eventPayload.id),
          Promise.resolve(failedRow as unknown as DeliveryRow)
        )
      }
      msg.ack()
      logger.error('webhook_delivery_terminal_failed', {
        webhookId: message.webhookId,
        eventId: message.eventPayload.id,
        attempts,
        error: errorMessage,
      })
    } catch {
      logger.error('webhook_delivery_payload_lost', {
        webhookId: message.webhookId,
        eventId: message.eventPayload?.id,
        attempts,
        detail:
          'failed-delivery write failed on the final code-side attempt; the queue message will not be redelivered by this consumer and its payload is unrecoverable from the queue (no consumer is attached to the dead_letter_queue)',
      })
    }
  }
}

export async function handleQueue(
  batch: MessageBatch<WebhookQueueMessage>,
  env: Env
): Promise<void> {
  const orm = drizzle(env.DB)

  const caches: BatchCaches = {
    webhooks: new Map(),
    deliveries: new Map(),
  }
  const ctx: QueueContext = {
    orm,
    env,
    caches,
    loadWebhook: createWebhookLoader(orm, caches.webhooks),
    loadExistingDelivery: createDeliveryLoader(orm, caches.deliveries),
  }

  await prefetchWebhookRows(orm, batch.messages, caches.webhooks)
  await prefetchDeliveryRows(orm, batch.messages, caches.deliveries)

  await runWithConcurrency(batch.messages, WEBHOOK_CONSUMER_CONCURRENCY, (msg) =>
    processQueueMessage(msg, ctx)
  )
}
