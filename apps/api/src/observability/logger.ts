type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * Structured single-line JSON logger.
 *
 * Every entry is emitted as one JSON line ({ level, timestamp, message, ...fields })
 * so Cloudflare Logpush can parse it without multi-argument console reconstruction.
 * Sensitive fields are redacted via a key denylist before serialization.
 */

const REDACTED = '[REDACTED]'
const MAX_REDACT_DEPTH = 6

// Normalized (lowercase, alphanumeric-only) key fragments that must never be logged.
const REDACTION_DENYLIST = [
  'authorization',
  'cookie',
  'password',
  'secret',
  'token',
  'webhooksecret',
  'apikey',
] as const

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isRedactedKey(key: string): boolean {
  const normalized = normalizeKey(key)
  return REDACTION_DENYLIST.some((term) => normalized.includes(term))
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (depth >= MAX_REDACT_DEPTH) return '[Truncated]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack } : {}),
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen))
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isRedactedKey(key) ? REDACTED : redactValue(entry, depth + 1, seen)
  }
  return out
}

function redactContext(context: Record<string, unknown>): Record<string, unknown> {
  return redactValue(context, 0, new WeakSet()) as Record<string, unknown>
}

function emit(level: LogLevel, message: string, context: Record<string, unknown>): void {
  const entry = {
    level,
    timestamp: new Date().toISOString(),
    message,
    ...redactContext(context),
  }
  let line: string
  try {
    line = JSON.stringify(entry)
  } catch {
    line = JSON.stringify({
      level,
      timestamp: entry.timestamp,
      message,
      logError: 'context_unserializable',
    })
  }
  // Single-line JSON on the level-appropriate console stream.
  if (level === 'debug') console.debug(line)
  else if (level === 'warn') console.warn(line)
  else if (level === 'error') console.error(line)
  else console.log(line)
}

export const logger = {
  debug(message: string, context: Record<string, unknown> = {}) {
    if (process.env.DEBUG || process.env.NODE_ENV === 'development') {
      emit('debug', message, context)
    }
  },
  info(message: string, context: Record<string, unknown> = {}) {
    emit('info', message, context)
  },
  warn(message: string, context: Record<string, unknown> = {}) {
    emit('warn', message, context)
  },
  error(message: string, context: Record<string, unknown> = {}) {
    emit('error', message, context)
  },
}