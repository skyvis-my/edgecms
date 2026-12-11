import type { Database } from '@/database/db'
import type { ServiceResult } from '@/shared/types/result'
import {
  type WebhookDestinationPolicy,
  validateWebhookDestination,
} from './webhook-destination-policy'
import { type WebhookRow, WEBHOOK_MAX_PER_TENANT, webhooksRepository } from './webhooks.repository'
import { readResponseBodyCapped, signSerializedPayload } from './webhook-delivery.service'

/** Input for creating a webhook. */
export interface CreateWebhookInput {
  url: string
  events: string[]
  headers?: Record<string, string>
  enabled?: boolean
  retryMaxRetries?: number
  retryBackoff?: 'exponential' | 'linear'
  retryTimeout?: number
}

/** Input for updating a webhook. */
export interface UpdateWebhookInput {
  url?: string
  events?: string[]
  headers?: Record<string, string>
  enabled?: boolean
  retryMaxRetries?: number
  retryBackoff?: 'exponential' | 'linear'
  retryTimeout?: number
}

/** Test delivery response. */
export interface TestDeliveryResult {
  status: number
  body: string
  success: boolean
}

const MAX_STORED_RESPONSE_BODY_BYTES = 10_240
const MAX_QUEUE_RETRIES = 5

/**
 * Header names the delivery signer owns. A webhook row that carries any of them
 * would send a static attacker-chosen "signature" instead of the HMAC computed
 * over the payload, so they are denied at write time and stripped on the send
 * path. Compared case-insensitively: HTTP header names are case-insensitive, and
 * a mixed-case variant would otherwise be sent alongside the real signature.
 */
/**
 * Header names the delivery path owns outright: the computed HMAC signature
 * names, the fixed content headers, and the trace/correlation headers the
 * consumer stamps per delivery. A webhook row that carries any of them would
 * override (or, by case-variant duplication, corrupt) a header the delivery
 * relies on, so they are denied at write time and stripped on the send path.
 * Compared case-insensitively: HTTP header names are case-insensitive, and a
 * mixed-case variant would otherwise be sent alongside the real header.
 */
export const RESERVED_WEBHOOK_HEADER_NAMES = [
  'x-edgecms-signature',
  'x-webhook-signature',
  'content-type',
  'content-length',
  'host',
  'user-agent',
  'x-request-id',
  'x-webhook-delivery-id',
  'traceparent',
  'tracestate',
  'x-edgecms-origin-request-id',
  'x-b3-traceid',
  'x-b3-spanid',
  'x-b3-parentspanid',
  'x-b3-sampled',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
]

const WEBHOOK_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_CUSTOM_WEBHOOK_HEADERS = 32
const MAX_WEBHOOK_HEADER_NAME_LENGTH = 64
const MAX_WEBHOOK_HEADER_VALUE_LENGTH = 1024

export function isValidWebhookHeaderName(name: string): boolean {
  return name.length <= MAX_WEBHOOK_HEADER_NAME_LENGTH && WEBHOOK_HEADER_NAME_PATTERN.test(name)
}

export function isValidWebhookHeaderValue(value: string): boolean {
  return value.length <= MAX_WEBHOOK_HEADER_VALUE_LENGTH && !/[\r\n\x00]/.test(value)
}

/**
 * Custom-header entries that could never be sent safely: non-token names,
 * CR/LF/NUL-bearing or oversized values, non-string values (DB-cast rows),
 * or an entry count above the cap. Reported by name for write-time errors;
 * the send path strips the same entries instead of failing the delivery.
 */
export function findInvalidWebhookHeaderNames(
  headers?: Record<string, string> | null,
): string[] {
  if (!headers) return []
  const invalid: string[] = []
  const entries = Object.entries(headers)
  if (entries.length > MAX_CUSTOM_WEBHOOK_HEADERS) {
    invalid.push(`(more than ${MAX_CUSTOM_WEBHOOK_HEADERS} headers)`)
  }
  for (const [name, value] of entries) {
    if (
      !isValidWebhookHeaderName(name) ||
      typeof value !== 'string' ||
      !isValidWebhookHeaderValue(value)
    ) {
      invalid.push(name)
    }
  }
  return invalid
}

export function findReservedWebhookHeaderNames(
  headers?: Record<string, string> | null
): string[] {
  if (!headers) return []
  return Object.keys(headers).filter((name) =>
    RESERVED_WEBHOOK_HEADER_NAMES.includes(name.trim().toLowerCase())
  )
}

export function stripReservedWebhookHeaders(
  headers?: Record<string, string> | null
): Record<string, string> {
  if (!headers) return {}
  const safe: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (RESERVED_WEBHOOK_HEADER_NAMES.includes(name.trim().toLowerCase())) continue
    if (!isValidWebhookHeaderName(name) || typeof value !== 'string' || !isValidWebhookHeaderValue(value)) continue
    safe[name] = value
  }
  return safe
}

function reservedHeaderError(
  headers?: Record<string, string> | null
): ServiceResult<never> | null {
  const reserved = findReservedWebhookHeaderNames(headers)
  if (reserved.length > 0) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Reserved signing headers cannot be configured on a webhook: ${reserved.join(', ')}. The signature is computed from the payload and the webhook secret.`,
      },
    }
  }
  const invalid = findInvalidWebhookHeaderNames(headers)
  if (invalid.length > 0) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Invalid custom webhook headers: ${invalid.join(', ')}. Header names must be HTTP tokens of at most ${MAX_WEBHOOK_HEADER_NAME_LENGTH} chars, values must not contain CR/LF/NUL or exceed ${MAX_WEBHOOK_HEADER_VALUE_LENGTH} chars, and at most ${MAX_CUSTOM_WEBHOOK_HEADERS} headers may be configured.`,
      },
    }
  }
  return null
}

function clampWebhookTimeoutSeconds(value: number): number {
  if (!Number.isFinite(value)) return 30
  return Math.min(120, Math.max(5, Math.trunc(value)))
}

function normalizeRetryMaxRetries(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return MAX_QUEUE_RETRIES
  }
  return Math.min(MAX_QUEUE_RETRIES, Math.max(1, Math.trunc(value)))
}

/**
 * Generate a cryptographically secure random hex string.
 * Used for webhook signing secrets.
 */
function generateSecret(length = 32): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Validate webhook URL.
 * Must be HTTPS for security.
 */
function validateUrl(
  url: string,
  policy?: WebhookDestinationPolicy
): { valid: true } | { valid: false; error: string } {
  return validateWebhookDestination(url, policy)
}

/**
 * Validate webhook events array.
 * Must contain at least one valid event type.
 */
const VALID_EVENT_TYPES = [
  'entry.created',
  'entry.updated',
  'entry.deleted',
  'entry.published',
  'entry.unpublished',
  'entry.scheduled',
  'entry.bulk_updated',
  'relation.linked',
  'relation.unlinked',
  'collection.created',
  'collection.updated',
  'collection.deleted',
]

function validateEvents(events: string[]): { valid: true } | { valid: false; error: string } {
  if (!events || events.length === 0) {
    return { valid: false, error: 'Events array must contain at least one event type' }
  }

  const invalidEvents = events.filter((e) => !VALID_EVENT_TYPES.includes(e))
  if (invalidEvents.length > 0) {
    return {
      valid: false,
      error: `Invalid event types: ${invalidEvents.join(', ')}. Valid types: ${VALID_EVENT_TYPES.join(', ')}`,
    }
  }

  return { valid: true }
}

/**
 * Business logic layer for webhooks.
 *
 * Orchestrates repository calls with validation, secret generation,
 * and error handling.
 */
export const webhooksService = {
  /** List all webhooks. */
  async findAll(db: Database, tenantId?: string): Promise<ServiceResult<WebhookRow[]>> {
    const data = tenantId
      ? await webhooksRepository.findAll(db, tenantId)
      : await webhooksRepository.findAll(db)
    return { success: true, data }
  },

  /** Get a webhook by ID. */
  async findById(db: Database, id: string, tenantId?: string): Promise<ServiceResult<WebhookRow>> {
    const webhook = tenantId
      ? await webhooksRepository.findById(db, id, tenantId)
      : await webhooksRepository.findById(db, id)
    if (!webhook) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${id}' not found` },
      }
    }
    return { success: true, data: webhook }
  },

  /** Create a new webhook with auto-generated ID and secret. */
  async create(
    db: Database,
    input: CreateWebhookInput,
    tenantId?: string,
    policy?: WebhookDestinationPolicy
  ): Promise<ServiceResult<WebhookRow>> {
    // Validate URL
    const urlValidation = validateUrl(input.url, policy)
    if (!urlValidation.valid) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: urlValidation.error },
      }
    }

    // Validate events
    const eventsValidation = validateEvents(input.events)
    if (!eventsValidation.valid) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: eventsValidation.error },
      }
    }

    // Deny stored headers that would override the delivery HMAC (W1).
    const reservedError = reservedHeaderError(input.headers)
    if (reservedError) return reservedError

    // Per-tenant registration cap. Without it N is caller-controlled and every
    // one of those N rows becomes a queue message per event, so the ceiling the
    // producer scans under (WEBHOOK_FANOUT_CEILING) would silently discard
    // subscribers instead of this call refusing to create them.
    const tenantScope = tenantId ?? 'global'
    const existingCount = await webhooksRepository.countByTenant(db, tenantScope)
    if (existingCount >= WEBHOOK_MAX_PER_TENANT) {
      return {
        success: false,
        error: {
          code: 'LIMIT_EXCEEDED',
          message: `Webhook limit reached: a tenant may register at most ${WEBHOOK_MAX_PER_TENANT} webhooks (found ${existingCount}). Delete or disable unused webhooks first.`,
        },
      }
    }

    // Generate ID and secret
    const id = crypto.randomUUID()
    const secret = generateSecret(32)
    const now = new Date().toISOString()

    const row = await webhooksRepository.create(db, {
      id,
      tenantId: tenantScope,
      url: input.url,
      events: input.events,
      secret,
      headers: input.headers ?? null,
      enabled: input.enabled ?? true,
      retryMaxRetries: normalizeRetryMaxRetries(input.retryMaxRetries),
      retryBackoff: input.retryBackoff ?? 'exponential',
      retryTimeout: input.retryTimeout ?? 30,
      createdAt: now,
      updatedAt: now,
    })

    return { success: true, data: row }
  },

  /** Update an existing webhook by ID. */
  async update(
    db: Database,
    id: string,
    input: UpdateWebhookInput,
    tenantId?: string,
    policy?: WebhookDestinationPolicy
  ): Promise<ServiceResult<WebhookRow>> {
    const existing = tenantId
      ? await webhooksRepository.findById(db, id, tenantId)
      : await webhooksRepository.findById(db, id)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${id}' not found` },
      }
    }

    // Validate URL if being updated
    if (input.url) {
      const urlValidation = validateUrl(input.url, policy)
      if (!urlValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: urlValidation.error },
        }
      }
    }

    // Validate events if being updated
    if (input.events) {
      const eventsValidation = validateEvents(input.events)
      if (!eventsValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: eventsValidation.error },
        }
      }
    }

    if (input.headers) {
      const reservedError = reservedHeaderError(input.headers)
      if (reservedError) return reservedError
    }

    const now = new Date().toISOString()
    const updateInput: UpdateWebhookInput = { ...input }
    if (updateInput.retryMaxRetries !== undefined) {
      updateInput.retryMaxRetries = normalizeRetryMaxRetries(updateInput.retryMaxRetries)
    }

    const updated = tenantId
      ? await webhooksRepository.update(
          db,
          id,
          {
            ...updateInput,
            updatedAt: now,
          },
          tenantId
        )
      : await webhooksRepository.update(db, id, {
          ...updateInput,
          updatedAt: now,
        })

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${id}' not found` },
      }
    }

    return { success: true, data: updated }
  },

  /** Delete a webhook by ID. */
  async deleteById(
    db: Database,
    id: string,
    tenantId?: string
  ): Promise<ServiceResult<{ id: string }>> {
    const deleted = tenantId
      ? await webhooksRepository.deleteById(db, id, tenantId)
      : await webhooksRepository.deleteById(db, id)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${id}' not found` },
      }
    }
    return { success: true, data: { id } }
  },

  /** Send a test delivery to the webhook URL. */
  async testDelivery(
    db: Database,
    webhookId: string,
    tenantId?: string,
    policy?: WebhookDestinationPolicy
  ): Promise<ServiceResult<TestDeliveryResult>> {
    const webhook = tenantId
      ? await webhooksRepository.findById(db, webhookId, tenantId)
      : await webhooksRepository.findById(db, webhookId)
    if (!webhook) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${webhookId}' not found` },
      }
    }

    // Create test payload
    const testPayload = {
      event: 'test',
      timestamp: new Date().toISOString(),
      data: { test: true },
    }

    /**
     * Every non-success outcome lands in the delivery log, so a refused
     * destination is visible to operators instead of looking like an
     * untested webhook.
     */
    const recordFailedDelivery = async (
      responseStatus: number | null,
      reason: string
    ): Promise<void> => {
      const now = new Date().toISOString()
      await webhooksRepository.createDelivery(db, {
        id: crypto.randomUUID(),
        webhookId: webhook.id,
        eventId: crypto.randomUUID(),
        eventType: 'test',
        payload: testPayload,
        status: 'failed',
        attempts: 1,
        lastAttemptAt: now,
        nextRetryAt: null,
        responseStatus,
        responseBody: reason.slice(0, MAX_STORED_RESPONSE_BODY_BYTES),
        createdAt: now,
      })
    }

    // The same destination policy the queue send path applies, BEFORE the
    // request: this endpoint reflects up to 10KB of the response body back to an
    // editor-role caller, so an unvalidated URL would be an arbitrary
    // scheme/port proxy with readable responses.
    const destination = validateWebhookDestination(webhook.url, policy)
    if (!destination.valid) {
      await recordFailedDelivery(null, destination.error)
      return {
        success: false,
        error: { code: 'FORBIDDEN', message: `Test delivery refused: ${destination.error}` },
      }
    }

    // Send POST request to webhook URL
    try {
      const serializedBody = JSON.stringify(testPayload)
      const signingHeaders = await signSerializedPayload(webhook.secret, serializedBody)
      // Configured headers first (reserved owned names stripped, invalid
      // entries dropped); owned content headers override, HMAC merged last —
      // the test ping is verifiable exactly like a real delivery.
      const headers: Record<string, string> = {
        ...stripReservedWebhookHeaders(webhook.headers),
        'Content-Type': 'application/json',
        'User-Agent': 'EdgeCMS-Webhook/1.0',
        ...signingHeaders,
      }

      // Redirects are refused: following them would move the request to a
      // destination that was never validated.
      const response = await fetch(webhook.url, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(clampWebhookTimeoutSeconds(webhook.retryTimeout) * 1000),
        redirect: 'manual',
      })

      if (response.status >= 300 && response.status < 400) {
        const reason = `Delivery refused: webhook endpoint returned redirect (${response.status}); redirects are not followed`
        await recordFailedDelivery(response.status, reason)
        return {
          success: false,
          error: { code: 'DELIVERY_FAILED', message: `Failed to deliver test webhook: ${reason}` },
        }
      }

      const body = await readResponseBodyCapped(response, MAX_STORED_RESPONSE_BODY_BYTES)

      // Record test delivery
      const now = new Date().toISOString()
      await webhooksRepository.createDelivery(db, {
        id: crypto.randomUUID(),
        webhookId: webhook.id,
        eventId: crypto.randomUUID(),
        eventType: 'test',
        payload: testPayload,
        status: response.ok ? 'delivered' : 'failed',
        attempts: 1,
        lastAttemptAt: now,
        nextRetryAt: null,
        responseStatus: response.status,
        responseBody: body,
        createdAt: now,
      })

      return {
        success: true,
        data: {
          status: response.status,
          body,
          success: response.ok,
        },
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      await recordFailedDelivery(null, errorMessage)

      return {
        success: false,
        error: {
          code: 'DELIVERY_FAILED',
          message: `Failed to deliver test webhook: ${errorMessage}`,
        },
      }
    }
  },

  /** Get delivery logs for a webhook with pagination. */
  async getDeliveries(
    db: Database,
    webhookId: string,
    tenantId?: string,
    options?: { limit?: number; offset?: number }
  ): Promise<ServiceResult<{ deliveries: unknown[]; total: number }>> {
    const webhook = tenantId
      ? await webhooksRepository.findById(db, webhookId, tenantId)
      : await webhooksRepository.findById(db, webhookId)
    if (!webhook) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Webhook '${webhookId}' not found` },
      }
    }

    const deliveries = await webhooksRepository.findDeliveries(db, webhookId, options)
    // The real trail length, not the page length: reporting `deliveries.length`
    // made a clamped page look like the whole history, so an operator stopped
    // paging and the audit trail past the first window was invisible. Tenant
    // ownership is already enforced by the findById above, so this must stay
    // unscoped to count exactly the rows the page above reads.
    const total = await webhooksRepository.countDeliveries(db, webhookId)

    return {
      success: true,
      data: {
        deliveries,
        total,
      },
    }
  },
}
