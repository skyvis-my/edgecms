
import type { Env } from '@/env'
import { logger } from '@/observability/logger'

// Ticket 49 (W6-08 P1, ported from MAIN): the default partition is 'global'
// — the same value intent rows store for scopeless writes — so an unscoped
// arm, its intent row, and its cancel all resolve to one DO instance.
// Pre-migration arms in the old 'default' partition are recovered by the
// sweeper re-notifying pending intents into the correct partition.
const SCHEDULER_DO_NAME = 'global'
const SCHEDULER_MAX_ATTEMPTS = 3
const SCHEDULER_BASE_BACKOFF_MS = 100
const SCHEDULER_MAX_BACKOFF_MS = 500
const SCHEDULER_FETCH_TIMEOUT_MS = 5000

export type SchedulerRequestOptions = {
  /**
   * Tenant partition for the scheduler DO (idFromName(tenantScope)); each
   * tenant gets its own DO instance, unscoped callers use SCHEDULER_DO_NAME.
   */
  tenantScope?: string
  /** R6 P1: /remove only disarms the transition armed for this exact scheduledAt. */
  scheduledAt?: string
  signal?: AbortSignal
  maxAttempts?: number
}

export class SchedulerRequestError extends Error {
  readonly status?: number
  readonly retryable: boolean

  constructor(message: string, opts?: { status?: number; retryable?: boolean }) {
    super(message)
    this.name = 'SchedulerRequestError'
    this.status = opts?.status
    this.retryable = opts?.retryable ?? false
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

function isAbortError(err: unknown): boolean {
  // AbortSignal.timeout() rejects with name 'TimeoutError', not 'AbortError';
  // treating a timeout as retryable would re-issue a call the caller already
  // gave up on (W5-08 P3, MAIN parity).
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
}

function backoffDelayMs(attempt: number): number {
  return Math.min(SCHEDULER_MAX_BACKOFF_MS, SCHEDULER_BASE_BACKOFF_MS * 2 ** attempt)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function getAttemptSignal(explicit?: AbortSignal): AbortSignal | undefined {
  if (explicit) return explicit
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      return AbortSignal.timeout(SCHEDULER_FETCH_TIMEOUT_MS)
    } catch {
      return undefined
    }
  }
  return undefined
}

function resolveMaxAttempts(requested?: number): number {
  return Math.min(
    SCHEDULER_MAX_ATTEMPTS,
    Math.max(1, Math.trunc(requested ?? SCHEDULER_MAX_ATTEMPTS))
  )
}

async function buildNonOkError(path: string, response: Response): Promise<SchedulerRequestError> {
  const retryable = isRetryableStatus(response.status)
  const body = await response.text().catch(() => '')
  return new SchedulerRequestError(
    `Scheduler DO request failed: ${path} returned status ${response.status}` +
      (body ? `: ${body.slice(0, 200)}` : ''),
    { status: response.status, retryable }
  )
}

async function attemptSchedulerFetch(
  stub: DurableObjectStub,
  path: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<Response> {
  const response = await stub.fetch(`http://internal${path}`, {
    ...init,
    ...(signal ? { signal } : {}),
  })
  if (response.ok) return response
  throw await buildNonOkError(path, response)
}

function shouldRethrowAttempt(err: unknown): boolean {
  return isAbortError(err) || (err instanceof SchedulerRequestError && !err.retryable)
}

async function logRetryAndBackoff(
  path: string,
  attempt: number,
  maxAttempts: number,
  err: unknown
): Promise<void> {
  logger.warn('scheduler_request_retry', {
    path,
    attempt: attempt + 1,
    maxAttempts,
    error: err instanceof Error ? err.message : String(err),
  })
  await sleep(backoffDelayMs(attempt))
}

async function schedulerFetch(
  env: Env,
  path: string,
  init: RequestInit,
  opts?: SchedulerRequestOptions
): Promise<Response> {
  const maxAttempts = resolveMaxAttempts(opts?.maxAttempts)
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const stub = env.PUBLISH_SCHEDULER.get(
      env.PUBLISH_SCHEDULER.idFromName(opts?.tenantScope?.trim() || SCHEDULER_DO_NAME)
    )
    const signal = getAttemptSignal(opts?.signal)

    try {
      return await attemptSchedulerFetch(stub, path, init, signal)
    } catch (err) {
      if (shouldRethrowAttempt(err)) throw err

      lastError = err
      if (attempt === maxAttempts - 1) break
      await logRetryAndBackoff(path, attempt, maxAttempts, err)
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new SchedulerRequestError(`Scheduler DO request failed: ${path}`, { retryable: true })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object'
}

function isPendingTransition(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (typeof value.entryId !== 'string' || typeof value.scheduledAt !== 'string') return false
  return value.transitionType === 'publish' || value.transitionType === 'unpublish'
}

export async function notifySchedule(
  env: Env,
  entryId: string,
  transitionType: 'publish' | 'unpublish',
  scheduledAt: string,
  metadata?: {
    collectionSlug?: string
    locales?: string[]
    tenantScope?: string
  },
  opts?: SchedulerRequestOptions
): Promise<void> {
  const response = await schedulerFetch(
    env,
    '/add',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entryId,
        transitionType,
        scheduledAt,
        collectionSlug: metadata?.collectionSlug,
        locales: metadata?.locales,
        tenantScope: metadata?.tenantScope,
      }),
    },
    // Ticket 49: route the arm to the tenant's DO partition (explicit opts
    // win over metadata; metadata is what schedule handlers/sweeper pass).
    { ...opts, tenantScope: opts?.tenantScope ?? metadata?.tenantScope }
  )
  await response.text().catch(() => '')
}

export async function cancelSchedule(
  env: Env,
  entryId: string,
  transitionType: 'publish' | 'unpublish',
  opts?: SchedulerRequestOptions
): Promise<void> {
  const response = await schedulerFetch(
    env,
    '/remove',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entryId,
        transitionType,
        ...(opts?.scheduledAt ? { scheduledAt: opts.scheduledAt } : {}),
      }),
    },
    opts
  )
  await response.text().catch(() => '')
}

export async function getQueue(
  env: Env,
  opts?: SchedulerRequestOptions
): Promise<
  {
    entryId: string
    transitionType: 'publish' | 'unpublish'
    scheduledAt: string
  }[]
> {
  const response = await schedulerFetch(env, '/queue', { method: 'GET' }, opts)

  let data: unknown
  try {
    data = await response.json()
  } catch (err) {
    throw new SchedulerRequestError(
      `Scheduler DO request failed: /queue returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { status: response.status, retryable: false }
    )
  }
  if (!isRecord(data) || !Array.isArray(data.queue) || !data.queue.every(isPendingTransition)) {
    throw new SchedulerRequestError('Scheduler DO request failed: /queue returned malformed payload', {
      status: response.status,
      retryable: false,
    })
  }

  return data.queue as {
    entryId: string
    transitionType: 'publish' | 'unpublish'
    scheduledAt: string
  }[]
}
