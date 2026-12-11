import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

/**
 * Cloudflare Queues sizing limits for the webhook producer.
 *
 * Cloudflare caps individual messages at 128 KB and `sendBatch` at 256 KB,
 * where 1 KB is 1,000 bytes. Batch planning leaves room for queue metadata.
 */

/** Hard platform cap for one message body. A message above it can never be sent. */
export const QUEUE_MESSAGE_MAX_BYTES = 128_000

/** Self-imposed cap for one `sendBatch` REQUEST body (below the platform cap). */
export const QUEUE_BATCH_MAX_BYTES = 240 * 1024

/** Message-count ceiling for one request (mirrors the previous batch size). */
export const QUEUE_BATCH_MAX_MESSAGES = 100

/**
 * Bytes reserved per message for the queue envelope that surrounds the body in
 * the request (`{ body: ... }` wrapper, index, and JSON escaping growth). Only a
 * conservative constant, never measured: an under-estimate is corrected by the
 * rejection check in `sendQueueMessages`.
 */
export const QUEUE_ENVELOPE_RESERVE_BYTES = 1_024

/** Fixed cost of the JSON array wrapping one request. */
const QUEUE_BATCH_ARRAY_OVERHEAD_BYTES = 2

export type QueuePayloadFailure =
  | { reason: 'unserializable'; index: number; error: string }
  | { reason: 'oversize'; index: number; bytes: number }

export type QueueSendRejection = { index?: number; reason?: string }

export class QueuePayloadError extends Error {
  readonly failures: QueuePayloadFailure[]
  readonly rejections: QueueSendRejection[]

  constructor(message: string, details: { failures?: QueuePayloadFailure[]; rejections?: QueueSendRejection[] }) {
    super(message)
    this.name = 'QueuePayloadError'
    this.failures = details.failures ?? []
    this.rejections = details.rejections ?? []
  }
}

/** UTF-8 byte length of a value's JSON form, or null when it cannot be serialized. */
export function serializedByteLength(value: unknown): number | null {
  let json: string
  try {
    json = JSON.stringify(value)
  } catch {
    return null
  }
  // JSON.stringify returns undefined for functions, symbols and undefined.
  if (typeof json !== 'string') return null
  // A TextEncoder over a huge string is fine on Workers, but a value that
  // stringifies to nothing is not a queue message either.
  return new TextEncoder().encode(json).length
}

/**
 * Group messages into requests that each fit within `maxBytes` and
 * `maxMessages`. Messages that cannot be serialized or that individually
 * exceed the per-message cap are returned in `dropped` instead of being
 * silently sent-and-rejected.
 */
export function planQueueBatches<T>(
  messages: T[],
  opts?: { maxBytes?: number; maxMessages?: number; maxMessageBytes?: number }
): { batches: T[][]; dropped: QueuePayloadFailure[] } {
  const maxBytes = Math.max(1, Math.floor(opts?.maxBytes ?? QUEUE_BATCH_MAX_BYTES))
  const maxMessages = Math.max(1, Math.floor(opts?.maxMessages ?? QUEUE_BATCH_MAX_MESSAGES))
  const maxMessageBytes = Math.max(1, Math.floor(opts?.maxMessageBytes ?? QUEUE_MESSAGE_MAX_BYTES))

  const batches: T[][] = []
  const dropped: QueuePayloadFailure[] = []
  let current: T[] = []
  let currentBytes = QUEUE_BATCH_ARRAY_OVERHEAD_BYTES

  const flush = () => {
    if (current.length > 0) batches.push(current)
    current = []
    currentBytes = QUEUE_BATCH_ARRAY_OVERHEAD_BYTES
  }

  messages.forEach((message, index) => {
    const bodyBytes = serializedByteLength(message)
    if (bodyBytes === null) {
      dropped.push({ reason: 'unserializable', index, error: 'value cannot be JSON-serialized' })
      return
    }
    if (bodyBytes > maxMessageBytes) {
      dropped.push({ reason: 'oversize', index, bytes: bodyBytes })
      return
    }
    const withMessage = currentBytes + bodyBytes + QUEUE_ENVELOPE_RESERVE_BYTES
    if (current.length >= maxMessages || (current.length > 0 && withMessage > maxBytes)) flush()
    current.push(message)
    currentBytes += bodyBytes + QUEUE_ENVELOPE_RESERVE_BYTES
  })
  flush()

  return { batches, dropped }
}

/**
 * Throw when a single message (e.g. a redrive body) can never fit the queue
 * cap. Used where splitting is not an option.
 */
export function assertQueueMessageFits<T>(message: T, context: Record<string, unknown> = {}): void {
  const bytes = serializedByteLength(message)
  if (bytes !== null && bytes <= QUEUE_MESSAGE_MAX_BYTES) return
  const reason = bytes === null ? 'unserializable' : 'oversize'
  incrementMetric('webhook_queue_oversize_total', { reason })
  logger.warn('webhook_queue_message_oversize_deferred', {
    ...context,
    reason,
    bytes: bytes ?? -1,
    maxBytes: QUEUE_MESSAGE_MAX_BYTES,
  })
  throw new QueuePayloadError(`Webhook queue message ${reason} (>${String(QUEUE_MESSAGE_MAX_BYTES)} bytes)`, {
    failures: [{ reason, index: 0, bytes: bytes ?? 0, error: reason === 'unserializable' ? 'value cannot be JSON-serialized' : '' }],
  })
}

/**
 * Read rejection entries out of a `sendBatch` response.
 *
 * Only the explicitly named fields are trusted: the installed
 * `@cloudflare/workers-types` types the call as resolving with no
 * accepted/rejected breakdown at all, so a missing field means "no rejection
 * signal" (tests and older runtimes resolve `undefined`/`[]`), while any
 * reported entry means at least one message never reached the queue.
 */
function extractRejections(response: unknown): QueueSendRejection[] {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return []
  const record = response as Record<string, unknown>
  const raw = Array.isArray(record.rejected)
    ? record.rejected
    : Array.isArray(record.errors)
      ? record.errors
      : []
  return raw.map((entry, index) => {
    if (entry && typeof entry === 'object') {
      const item = entry as Record<string, unknown>
      return {
        index: typeof item.index === 'number' ? item.index : index,
        reason: typeof item.reason === 'string' ? item.reason : 'rejected',
      }
    }
    return { index, reason: 'rejected' }
  })
}

/**
 * Send messages as byte-bounded batches. Throws `QueuePayloadError` when a
 * message cannot fit the caps (NOTHING is sent — the caller keeps its row
 * retryable instead of acking a partial delivery) or when any request reports
 * rejections.
 *
 * Callers must treat a throw as "not queued": `relayOutbox` leaves the outbox
 * row pending with backoff, and the live producer skips its `markSent`, so the
 * relay replays the same event with the same ids (the consumer dedups on
 * eventId + webhookId).
 *
 * Returns the number of messages planned/sent, so callers can keep their
 * existing counts.
 */
export async function sendQueueMessages<T>(
  queue: Pick<Queue<T>, 'sendBatch'>,
  messages: T[],
  context: { eventId?: string; eventType?: string; source?: string } = {}
): Promise<{ sent: number; batches: number }> {
  if (messages.length === 0) return { sent: 0, batches: 0 }
  const { batches, dropped } = planQueueBatches(messages)

  if (dropped.length > 0) {
    for (const failure of dropped) {
      incrementMetric('webhook_queue_oversize_total', { reason: failure.reason })
    }
    logger.warn('webhook_queue_message_oversize_deferred', {
      eventId: context.eventId,
      eventType: context.eventType,
      source: context.source ?? 'unknown',
      dropped: dropped.length,
      queued: messages.length,
      reasons: [...new Set(dropped.map((f) => f.reason))].join(','),
      maxMessageBytes: QUEUE_MESSAGE_MAX_BYTES,
    })
    // Fail closed BEFORE sending: acking a subset while the rest is unsendable
    // would lose the durable intent, and the row can never be sent whole until
    // the payload shrinks. The outbox ceiling dead-letters it with an audit row.
    throw new QueuePayloadError(
      `Webhook queue payload exceeds the ${String(QUEUE_MESSAGE_MAX_BYTES)} byte cap (${String(dropped.length)} of ${String(messages.length)} messages)`,
      { failures: dropped }
    )
  }

  const rejections: QueueSendRejection[] = []
  for (const batch of batches) {
    const response = await queue.sendBatch(batch.map((body) => ({ body })))
    const rejected = extractRejections(response)
    if (rejected.length > 0) rejections.push(...rejected)
  }

  if (rejections.length > 0) {
    incrementMetric('webhook_queue_send_rejected_total', { source: context.source ?? 'unknown' })
    logger.warn('webhook_queue_send_batch_rejected', {
      eventId: context.eventId,
      eventType: context.eventType,
      source: context.source ?? 'unknown',
      rejected: rejections.length,
      queued: messages.length,
      reasons: [...new Set(rejections.map((r) => r.reason ?? 'rejected'))].join(','),
    })
    throw new QueuePayloadError(
      `Queue rejected ${String(rejections.length)} of ${String(messages.length)} webhook messages`,
      { rejections }
    )
  }

  return { sent: messages.length, batches: batches.length }
}
