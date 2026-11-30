/** The two request surfaces a key can arrive on. */
export type IdempotencyKeySource = {
  headers: Record<string, string | undefined>
  request: Request
}

/**
 * A caller-supplied idempotency key becomes part of a `processed_commands`
 * primary key (`<tenant>:idem_<key>[:<index>]`), and that row is written for
 * every successful command, so the key is storage the caller controls. The
 * legitimate producer in this repo derives 39-character keys
 * (`apps/admin/src/features/sync/sync-engine.ts`, `sync:<hash>:<hash>`); 128
 * leaves room for a caller that prefixes its own namespace.
 *
 * The body field is bounded by the route schema, but `Idempotency-Key` headers
 * bypass schemas entirely, so both surfaces have to be stated in one place
 * rather than discovered twice.
 */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128

/**
 * Resolve the request-level idempotency key in the documented precedence
 * order: Elysia's normalized headers, then the raw `Request`, then the body
 * field. Returns an `error` instead of silently dropping an over-long key —
 * a caller that believes its retry is idempotent but whose key was ignored
 * would get duplicate side effects, which is the failure this header exists
 * to prevent.
 */
export function resolveIdempotencyKey(
  ctx: IdempotencyKeySource,
  bodyKey?: string
): { key?: string; error?: string } {
  const headerValue =
    (ctx.headers as Record<string, string | undefined>)['idempotency-key'] ||
    ctx.request.headers.get('idempotency-key') ||
    undefined
  const value = headerValue || bodyKey || undefined
  if (value && value.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    return {
      error: `Idempotency key is too long. Max: ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
    }
  }
  return { key: value }
}
