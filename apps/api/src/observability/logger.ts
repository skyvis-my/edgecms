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

const normalizedKeyCache = new Map<string, string>()
const NORMALIZED_KEY_CACHE_MAX = 256

function normalizeKey(key: string): string {
  // Ticket 44: field-name vocabulary is small and repeated per log call;
  // memoize the lowercase+strip instead of recomputing per key per entry.
  const cached = normalizedKeyCache.get(key)
  if (cached !== undefined) return cached
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalizedKeyCache.size >= NORMALIZED_KEY_CACHE_MAX) normalizedKeyCache.clear()
  normalizedKeyCache.set(key, normalized)
  return normalized
}

function isRedactedKey(key: string): boolean {
  const normalized = normalizeKey(key)
  return REDACTION_DENYLIST.some((term) => normalized.includes(term))
}

/**
 * Redact sensitive patterns embedded in free text (message strings, error
 * messages, string field values): bearer tokens, JWTs, and key=value /
 * key: value assignments for credential-like names. Key-based redaction
 * alone cannot catch secrets smuggled inside messages.
 */
const SENSITIVE_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/\bbearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]'],
  [
    /\b(api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|cookie|key)(\s*[=:]\s*)("?)[^\s"',;&]+\3/gi,
    '$1$2[REDACTED]',
  ],
]

// Cheap trigger scan: the three replaces below can only match when the text
// carries a bearer/JWT marker or a `=`/`:` separator next to a credential
// name — the overwhelmingly common log strings (method/path/status/ids)
// skip all three passes (ticket 44).
const SENSITIVE_HINT_RE =
  /bearer|token|secret|password|passwd|authorization|cookie|apikey|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token/i

export function redactSensitiveText(text: string): string {
  if (
    !text.includes('eyJ') &&
    !text.includes('=') &&
    !text.includes(':') &&
    !SENSITIVE_HINT_RE.test(text)
  ) {
    return text
  }
  let out = text
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string' ? redactSensitiveText(value) : value
  }
  if (depth >= MAX_REDACT_DEPTH) return '[Truncated]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message),
      ...(value.stack ? { stack: redactSensitiveText(value.stack) } : {}),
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
  const redactedMessage = redactSensitiveText(message)
  const entry = {
    level,
    timestamp: new Date().toISOString(),
    message: redactedMessage,
    ...redactContext(context),
  }
  let line: string
  try {
    line = JSON.stringify(entry)
  } catch {
    line = JSON.stringify({
      level,
      timestamp: entry.timestamp,
      message: redactedMessage,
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