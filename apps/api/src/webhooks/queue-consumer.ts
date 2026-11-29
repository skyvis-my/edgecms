
import { drizzle } from 'drizzle-orm/d1'
import { and, eq, inArray } from 'drizzle-orm'
import { webhooks, webhookDeliveries } from '@/database/schema/webhooks.schema'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import {
  canDeliver,
  resolveEventTenantScope,
  type WebhookQueueMessage,
} from './queue-producer'
import {
  parseAllowedWebhookHosts,
  validateWebhookDestination,
} from './webhook-destination-policy'
import { isUniqueConstraintViolation } from './outbox.repository'
import { calculateJitteredBackoffDelay, signPayload } from './webhook-delivery.service'

const QUEUE_MAX_RETRIES = 5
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
    return rows[0]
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

type DeliveryResult = {
  success: boolean
  status: number
  body: string
}

async function deliverWebhook(message: WebhookQueueMessage): Promise<DeliveryResult> {
  try {
    const signingHeaders = await signPayload(message.webhookSecret, message.eventPayload)

    if (message.dryRun) {
      return {
        success: true,
        status: 204,
        body: 'Dry-run delivery: signed payload validated without outbound fetch.',
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'EdgeCMS-Webhooks/1.0',
      ...signingHeaders,
      ...message.webhookHeaders,
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), message.timeout * 1000)
    let response: Response
    try {
      response = await fetch(message.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(message.eventPayload),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timeoutId)
    }

    const bodyText = await response.text()
    const truncatedBody = bodyText.slice(0, 10240)

    return {
      success: response.ok,
      status: response.status,
      body: truncatedBody,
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

  const destinationValidation = validateWebhookDestination(webhook.url, {
    allowedHosts: parseAllowedWebhookHosts(ctx.env.WEBHOOK_ALLOWED_HOSTS),
  })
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
  row: DeliveryValues
): Promise<void> {
  await recordDelivery(ctx.orm, row)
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
  result: DeliveryResult
): Promise<void> {
  const currentAttempt = (msg.attempts || 0) + 1

  if (result.success) {
    await recordDeliveryOutcome(
      ctx,
      message,
      buildDeliveryRow(message, result, 'delivered', currentAttempt, null)
    )
    msg.ack()
    return
  }

  if (currentAttempt < effective.maxRetries) {
    const delaySeconds = calculateJitteredBackoffDelay(currentAttempt)
    const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString()
    await recordDeliveryOutcome(
      ctx,
      message,
      buildDeliveryRow(message, result, 'pending', currentAttempt, nextRetryAt)
    )
    msg.retry({ delaySeconds })
    return
  }

  await recordDeliveryOutcome(
    ctx,
    message,
    buildDeliveryRow(message, result, 'failed', currentAttempt, null)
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

  try {
    const plan = await planDelivery(ctx, message)
    if (plan.outcome === 'drop') {
      msg.ack()
      return
    }

    const result = await deliverWebhook(plan.effective)
    await finalizeDelivery(ctx, msg, message, plan.effective, result)
  } catch (error) {
    logger.error('webhook_queue_processing_failed', {
      error: error instanceof Error ? error.message : String(error),
    })

    msg.retry()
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
