/**
 * Webhook queue consumer for EdgeCMS.
 *
 * Processes batches of webhook delivery messages from Cloudflare Queues,
 * delivers HTTP POST requests with HMAC signatures, tracks delivery attempts,
 * and implements exponential backoff retry logic.
 */

import { drizzle } from 'drizzle-orm/d1'
import { eq } from 'drizzle-orm'
import { webhooks, webhookDeliveries } from '@/database/schema/webhooks.schema'
import type { Env } from '@/env'
import {
  canDeliver,
  resolveEventTenantScope,
  type WebhookQueueMessage,
} from './queue-producer'

/**
 * Exponential backoff delay calculation.
 *
 * Computes the delay in seconds for the next retry attempt based on the
 * number of attempts already made.
 *
 * Formula: delay = 10 * 3^(attempt - 1)
 * - Attempt 1: 10s
 * - Attempt 2: 30s
 * - Attempt 3: 90s
 * - Attempt 4: 270s
 * - Attempt 5: 810s
 *
 * @param attempt - The attempt number (1-based)
 * @returns Delay in seconds
 */
function calculateBackoffDelay(attempt: number): number {
  return 10 * 3 ** (attempt - 1)
}

/**
 * Generate HMAC-SHA256 signature for webhook payload.
 *
 * Signs the JSON-stringified event payload using the webhook's secret key
 * and returns the signature as a hex string prefixed with "sha256=".
 *
 * Uses the Web Crypto API available in Cloudflare Workers.
 *
 * @param payload - The webhook event payload object
 * @param secret - The webhook's HMAC secret key
 * @returns Promise resolving to signature string in format "sha256=<hex>"
 */
async function generateHmacSignature(payload: unknown, secret: string): Promise<string> {
  // Convert payload to JSON string
  const payloadString = JSON.stringify(payload)

  // Convert secret and payload to ArrayBuffers
  const encoder = new TextEncoder()
  const keyData = encoder.encode(secret)
  const messageData = encoder.encode(payloadString)

  // Import the secret as a CryptoKey
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )

  // Sign the payload
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, messageData)

  // Convert signature to hex string
  const hashArray = Array.from(new Uint8Array(signature))
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')

  return `sha256=${hashHex}`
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
    // Generate HMAC signature
    const signature = await generateHmacSignature(message.eventPayload, message.webhookSecret)

    // Build headers
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Webhook-Signature': signature,
      'User-Agent': 'EdgeCMS-Webhooks/1.0',
      ...message.webhookHeaders,
    }

    // Make HTTP POST request with timeout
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

  for (const msg of batch.messages) {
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
        console.warn('webhook_delivery_malformed_scope_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          messageTenantId: message.tenantId,
        })
        msg.ack()
        continue
      }

      if (!webhook || !canDeliver(webhook.tenantId, eventScope)) {
        console.warn('webhook_delivery_scope_mismatch_dropped', {
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          messageTenantId: message.tenantId,
          resolvedEventScope: eventScope,
          webhookTenantId: webhook?.tenantId ?? null,
        })
        msg.ack()
        continue
      }

      // Attempt delivery
      const result = await deliverWebhook(message)

      // Calculate current attempt number (0-based to 1-based)
      const currentAttempt = (msg.attempts || 0) + 1

      if (result.success) {
        // Delivery succeeded — record as 'delivered'
        await orm.insert(webhookDeliveries).values({
          id: crypto.randomUUID(),
          webhookId: message.webhookId,
          eventId: message.eventPayload.id,
          eventType: message.eventPayload.event,
          payload: message.eventPayload as unknown as Record<string, unknown>,
          status: 'delivered',
          attempts: currentAttempt,
          lastAttemptAt: new Date().toISOString(),
          nextRetryAt: null,
          responseStatus: result.status,
          responseBody: result.body,
          createdAt: new Date().toISOString(),
        })

        // Acknowledge the message to remove it from the queue
        msg.ack()
      } else {
        // Delivery failed
        if (currentAttempt < message.maxRetries) {
          // Retry with exponential backoff
          const delaySeconds = calculateBackoffDelay(currentAttempt)
          const nextRetryAt = new Date(Date.now() + delaySeconds * 1000).toISOString()

          // Record the failed attempt
          await orm.insert(webhookDeliveries).values({
            id: crypto.randomUUID(),
            webhookId: message.webhookId,
            eventId: message.eventPayload.id,
            eventType: message.eventPayload.event,
            payload: message.eventPayload as unknown as Record<string, unknown>,
            status: 'pending',
            attempts: currentAttempt,
            lastAttemptAt: new Date().toISOString(),
            nextRetryAt,
            responseStatus: result.status,
            responseBody: result.body,
            createdAt: new Date().toISOString(),
          })

          // Retry the message using Cloudflare Queue's native retry mechanism
          msg.retry()
        } else {
          // Max retries exhausted — mark as 'failed'
          await orm.insert(webhookDeliveries).values({
            id: crypto.randomUUID(),
            webhookId: message.webhookId,
            eventId: message.eventPayload.id,
            eventType: message.eventPayload.event,
            payload: message.eventPayload as unknown as Record<string, unknown>,
            status: 'failed',
            attempts: currentAttempt,
            lastAttemptAt: new Date().toISOString(),
            nextRetryAt: null,
            responseStatus: result.status,
            responseBody: result.body,
            createdAt: new Date().toISOString(),
          })

          // Acknowledge to prevent infinite retry
          msg.ack()

          console.error(
            `Webhook delivery failed after ${currentAttempt} attempts:`,
            `webhookId=${message.webhookId}`,
            `eventId=${message.eventPayload.id}`,
            `status=${result.status}`
          )
        }
      }
    } catch (error) {
      // Unexpected error during processing
      console.error(
        'Error processing webhook queue message:',
        error instanceof Error ? error.message : error
      )

      // Retry the message to prevent data loss
      msg.retry()
    }
  }
}
