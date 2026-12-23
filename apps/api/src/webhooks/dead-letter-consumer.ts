/**
 * Cloudflare Queues DLQ consumer for webhook deliveries.
 *
 * The webhook queue's consumers declare a `dead_letter_queue`
 * (edgecms-webhook-dlq*) in wrangler.toml / cloudflare.config.ts. Until this
 * handler existed that queue had NO consumer, so any message the platform
 * routed there — a worker crash-looping past the final delivery, a
 * dead_deliveries write failing on the last platform attempt — sat in the
 * DLQ invisible to `dead_deliveries`, the admin redrive endpoint, and
 * retention pruning until Cloudflare's 4-day DLQ retention dropped it.
 *
 * This consumer closes the loop: every DLQ message is persisted to the same
 * `dead_deliveries` table the main consumer writes on budget exhaustion, in
 * the shape `redriveDeadDeliveries` already understands (the original
 * `WebhookQueueMessage` as payload). Admins recover DLQ-originated rows
 * through the exact same list/redrive/prune paths as consumer-originated
 * rows — no second recovery workflow.
 *
 * Routing: Cloudflare delivers every consumed queue to the Worker's single
 * `queue` handler with `batch.queue` naming the source; `main.ts` dispatches
 * by that name (see `isDeadLetterQueueName`).
 *
 * Honest bounds:
 * - Ack happens ONLY after the row is proven stored (insert or dedup hit).
 *   A failed write calls `msg.retry()`; the DLQ consumer itself is configured
 *   with max_retries = 5 in wrangler.toml, after which the platform drops
 *   the message — that terminal drop is logged, never silent.
 * - Dedup rides the dead_deliveries PRIMARY KEY via a deterministic id
 *   derived from (eventId, webhookId): at-least-once DLQ redelivery of the
 *   same logical delivery collapses to one row.
 * - Payloads are bounded like the producer bounds them: oversized event
 *   payloads are slimmed with the same `slimWebhookEventForQueue` truncation
 *   and, if still above the 128,000-byte queue cap a redrive could never
 *   send, reduced to a truncation marker. A stored row must always be
 *   redriveable.
 */

import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import {
  DEAD_DELIVERIES_QUEUE_NAME,
  deadLetterDedupId,
  recordDeadDeliveryOnce,
} from './dead-letter.repository'
import { QUEUE_MESSAGE_MAX_BYTES, serializedByteLength } from './queue-payload-budget'
import { slimWebhookEventForQueue, type WebhookQueueMessage } from './queue-producer'

/** Queue names consumed by this handler (default + staging + production). */
export const DEAD_LETTER_QUEUE_NAMES = [
  'edgecms-webhook-dlq',
  'edgecms-webhook-dlq-staging',
  'edgecms-webhook-dlq-production',
] as const

export function isDeadLetterQueueName(queueName: string | undefined | null): boolean {
  return (
    typeof queueName === 'string' &&
    (DEAD_LETTER_QUEUE_NAMES as readonly string[]).includes(queueName)
  )
}

/** Delay before the platform redelivers a DLQ message whose row write failed. */
const DLQ_PERSIST_RETRY_DELAY_SECONDS = 60

const MAX_ERROR_CHARS = 2000

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Bound a queue-message-shaped DLQ body for durable storage, using the same
 * truncation the producer applies before enqueue so the stored row stays
 * inside the cap a later redrive send must fit (`assertQueueMessageFits`
 * refuses oversize bodies and would strand the row dead forever).
 */
function boundQueueMessageForStorage(message: WebhookQueueMessage): WebhookQueueMessage {
  const slimmed: WebhookQueueMessage = {
    ...message,
    eventPayload: slimWebhookEventForQueue(message.eventPayload),
  }
  if ((serializedByteLength(slimmed) ?? Number.POSITIVE_INFINITY) <= QUEUE_MESSAGE_MAX_BYTES) {
    return slimmed
  }
  const event = slimmed.eventPayload as unknown as Record<string, unknown>
  const data = asRecord(event.data)
  return {
    ...slimmed,
    eventPayload: {
      ...slimmed.eventPayload,
      data: {
        __webhookTruncated: true,
        keys: data ? Object.keys(data).slice(0, 20) : [],
      },
    } as WebhookQueueMessage['eventPayload'],
  }
}

/** Bound an unrecognized DLQ body so even a malformed message stays storable. */
function boundRawBodyForStorage(body: unknown): unknown {
  if ((serializedByteLength(body) ?? Number.POSITIVE_INFINITY) <= QUEUE_MESSAGE_MAX_BYTES) {
    return body
  }
  let preview = ''
  try {
    preview = JSON.stringify(body) ?? ''
  } catch {
    preview = ''
  }
  return { __webhookDlqTruncated: true, bodyPreview: preview.slice(0, 8000) }
}

async function handleDeadLetterMessage(
  queueName: string,
  msg: Message<unknown>,
  env: Env
): Promise<void> {
  const attempts = Math.max(1, Math.trunc(msg.attempts) || 1)
  const body = msg.body
  const record = asRecord(body)
  const eventPayload = record ? asRecord(record.eventPayload) : null
  const webhookId = record ? nonEmptyString(record.webhookId) : null
  const eventId = eventPayload ? nonEmptyString(eventPayload.id) : null
  const queueMessage =
    record && webhookId && eventPayload ? (body as WebhookQueueMessage) : null

  const payload = queueMessage
    ? boundQueueMessageForStorage(queueMessage)
    : boundRawBodyForStorage(body)
  // Same logical delivery redelivered by the platform must not mint a second
  // row; bodies without a delivery identity fall back to a fresh row each.
  const id =
    webhookId && eventId ? await deadLetterDedupId(eventId, webhookId) : crypto.randomUUID()
  const error = (
    queueMessage
      ? `Routed to Cloudflare dead-letter queue ${queueName} after ${attempts} platform delivery attempts (webhook queue max_retries exhausted or final-delivery persistence failed); recover via dead-letter redrive`
      : `Routed to Cloudflare dead-letter queue ${queueName} after ${attempts} platform delivery attempts, but the message body is not a WebhookQueueMessage; stored raw for operator inspection`
  ).slice(0, MAX_ERROR_CHARS)

  const persisted = await recordDeadDeliveryOnce(env.DB, {
    id,
    queue: DEAD_DELIVERIES_QUEUE_NAME,
    payload,
    error,
    attempts,
  })

  if (persisted) {
    msg.ack()
    logger.warn('webhook_dlq_message_recorded', {
      queue: queueName,
      webhookId,
      eventId,
      attempts,
    })
    incrementMetric('webhook_dlq_message_recorded_total', { queue: queueName })
    return
  }

  // The row is the only durable trace this message will ever have: never ack
  // an unproven write. The DLQ consumer's own max_retries bounds these
  // redeliveries; exhaustion drops the message at the platform (logged by
  // the failed attempts leading here), which is still more honest than
  // acking into silence on the first failure.
  logger.error('webhook_dlq_message_persist_failed', {
    queue: queueName,
    webhookId,
    eventId,
    attempts,
    detail:
      'dead_deliveries write failed for a DLQ message; retrying via platform redelivery instead of acking an unpersisted message',
  })
  incrementMetric('webhook_dlq_message_persist_failed_total', { queue: queueName })
  msg.retry({ delaySeconds: DLQ_PERSIST_RETRY_DELAY_SECONDS })
}

/**
 * Queue handler for the webhook DLQ (`edgecms-webhook-dlq*`). Persists each
 * exhausted message to `dead_deliveries` so the existing admin list/redrive
 * and retention prune cover platform-routed failures too.
 */
export async function handleDeadLetterQueue(
  batch: MessageBatch<unknown>,
  env: Env
): Promise<void> {
  const queueName = batch.queue ?? 'edgecms-webhook-dlq'
  for (const msg of batch.messages) {
    await handleDeadLetterMessage(queueName, msg, env)
  }
}
