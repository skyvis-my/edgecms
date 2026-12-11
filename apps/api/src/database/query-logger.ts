import { logger } from '@/observability/logger'

/**
 * Opt-in D1 query logging (EDGE_DEBUG_QUERIES=true).
 *
 * Enabled from env at worker bootstrap; when off, createDb passes no
 * logger and pays nothing. When on, every executed statement emits one
 * `d1_query` info line carrying ONLY a normalized fingerprint and the
 * parameter COUNT — parameter values are never logged (they routinely
 * carry emails, tokens, and content bodies). Fingerprints are bounded
 * in length and collapse literal/IN-list variation so the log stays
 * aggregatable by query shape.
 */

let enabled = false

export function setD1QueryLoggingEnabled(value: boolean): void {
  enabled = value
}

export function isD1QueryLoggingEnabled(): boolean {
  return enabled
}

const MAX_FINGERPRINT_LENGTH = 240

/**
 * Normalize a SQL string to its shape fingerprint:
 * - whitespace runs collapse to one space
 * - numeric and quoted-string literals become `?`
 * - `IN (?, ?, ?)` lists collapse to a single placeholder
 */
export function fingerprintQuery(query: string): string {
  const collapsed = query
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/"(?:[^"]|"")*"/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
  const inCollapsed = collapsed.replace(/\(\?(?:\s*,\s*\?)+\)/g, '(?)')
  return inCollapsed.length > MAX_FINGERPRINT_LENGTH
    ? `${inCollapsed.slice(0, MAX_FINGERPRINT_LENGTH)}…`
    : inCollapsed
}

/** Drizzle Logger implementation emitting fingerprint-only `d1_query` lines. */
export function createD1QueryLogger() {
  return {
    logQuery(query: string, params: unknown[]): void {
      logger.info('d1_query', {
        fingerprint: fingerprintQuery(query),
        paramCount: params.length,
      })
    },
  }
}
