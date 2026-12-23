export type ApiClientErrorInput = {
  status?: number
  code?: string
  message: string
  body?: unknown
  idempotencyKey?: string
}

export class ApiClientError extends Error {
  public readonly status?: number
  public readonly code?: string
  public readonly body?: unknown
  // R34 P2-4: first-attempt idempotency key minted by eden-client; the
  // offline hook persists it on the queued payload for replay dedup.
  public idempotencyKey?: string

  constructor(input: ApiClientErrorInput) {
    super(input.message)
    this.name = 'ApiClientError'
    this.status = input.status
    this.code = input.code
    this.body = input.body
    this.idempotencyKey = input.idempotencyKey
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number') return value
  }
  return undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

export function toApiClientError(
  input: unknown,
  fallback: Partial<Omit<ApiClientErrorInput, 'message'>> = {}
): ApiClientError {
  if (input instanceof ApiClientError) {
    return input
  }

  if (input instanceof Error) {
    return new ApiClientError({
      message: input.message,
      ...fallback,
    })
  }

  if (isRecord(input)) {
    return new ApiClientError({
      message: firstString(input.message, input.value) ?? 'Request failed',
      status: firstNumber(input.status, fallback.status),
      code: firstString(input.code, fallback.code),
      body: input,
    })
  }

  return new ApiClientError({
    message: 'Request failed',
    ...fallback,
  })
}

export type LimitErrorInfo = {
  kind: 'quota' | 'rate'
  dimension?: string
  upgradeUrl?: string
  retryAfterSeconds?: number
}

function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

export function getLimitErrorInfo(error: unknown): LimitErrorInfo | undefined {
  if (!(error instanceof ApiClientError)) return undefined
  const kind =
    error.code === 'QUOTA_EXCEEDED' ? 'quota' : error.code === 'RATE_LIMITED' ? 'rate' : undefined
  if (!kind) return undefined
  const body = isRecord(error.body) ? error.body : undefined
  const envelopeError = body && isRecord(body.error) ? body.error : undefined
  const details = envelopeError && isRecord(envelopeError.details) ? envelopeError.details : {}
  const retryAfterSeconds =
    typeof details.retryAfterSeconds === 'number' && details.retryAfterSeconds > 0
      ? details.retryAfterSeconds
      : undefined
  return {
    kind,
    ...(typeof details.dimension === 'string' && { dimension: details.dimension }),
    ...(safeHttpUrl(details.upgradeUrl) && { upgradeUrl: safeHttpUrl(details.upgradeUrl) }),
    ...(retryAfterSeconds && { retryAfterSeconds }),
  }
}
