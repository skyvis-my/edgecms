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

/**
 * Characters a server-derived key must leave free for a suffix a downstream layer
 * appends. `handleTransaction` re-keys every sub-command as
 * `${parentKey}:${subIndex}` (commands/engine.ts:1822-1827), so a parent key that
 * exactly fills `IDEMPOTENCY_KEY_MAX_LENGTH` would push the sub keys over the
 * bound that exists to keep caller-controlled ids out of a primary key. 8 covers
 * `:` plus a two-digit index (the transaction cap is 100) with room to spare.
 */
export const IDEMPOTENCY_KEY_DERIVED_RESERVE = 8

/**
 * Build one segment of a SHA-256 hex digest fallback. Kept local (rather than
 * importing `@/ai/preview-receipt.service`) so `shared/` never depends on a
 * feature module; the algorithm is identical to the one the import lane's
 * `deriveApplyIdempotencyKey` already uses.
 */
async function digestSegments(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The one place a SERVER-DERIVED idempotency key is built.
 *
 * `resolveIdempotencyKey` above answers "what did the caller send on this
 * request"; this answers "what slot does this server-owned unit of work own".
 * Both enforce the same ceiling, because the consequence of ignoring it is the
 * same in either direction: a key that is silently dropped leaves the retry
 * looking idempotent while actually minting a fresh `crypto.randomUUID()`
 * command id (engine.ts:1291/:1612) — i.e. the duplicate this key exists to
 * prevent. So this function never returns "no key": an over-long candidate
 * collapses its variable segments into a digest (deterministic, so the replay
 * still finds the same slot), and a prefix so long that even the digest form
 * does not fit throws instead of degrading to a keyless execution.
 *
 * Determinism contract: same `prefix` + same `segments` => same key, in every
 * isolate and on every retry. Callers must therefore pass IDENTITY segments
 * (a server-minted id plus a position), never content: a content hash makes two
 * legitimately identical commands in one reviewed plan collapse into one slot
 * and silently drop the second mutation.
 */
export async function deriveIdempotencyKey(
  prefix: string,
  segments: readonly string[],
  reserve: number = IDEMPOTENCY_KEY_DERIVED_RESERVE
): Promise<string> {
  const budget = IDEMPOTENCY_KEY_MAX_LENGTH - Math.max(0, reserve)
  const direct = [prefix, ...segments].join(':')
  if (direct.length <= budget) return direct
  const collapsed = `${prefix}:${await digestSegments(segments.join(':'))}`
  if (collapsed.length > budget) {
    throw new Error(
      `Derived idempotency key for prefix '${prefix}' exceeds the ${budget}-character budget even after digesting its segments; shorten the prefix or raise the reserve explicitly`
    )
  }
  return collapsed
}

/**
 * The namespace every AI-surface execution slot lives under, so a
 * `processed_commands` row is attributable to "an AI reviewed plan" and cannot
 * collide with the caller-supplied keys the HTTP commands endpoint accepts or
 * with the import lane's `ai-import:<set>:<row>` cursor-independent keys.
 */
export const AI_COMMAND_KEY_PREFIX = 'ai-cmd'

/**
 * Replay key for one POSITION of one reviewed AI preview receipt.
 *
 * `<receiptId>` is server-minted (`rcpt_<uuid>`, preview-receipt.service.ts:103)
 * and bound to a userId + tenant + plan hash, so `(receiptId, index)` names
 * exactly one command in exactly one reviewed plan and survives the two ways a
 * retry reaches it: the `dryRun:false` replay of the same receipt id, and a
 * second invocation whose receipt-consumption write was lost. Position (never
 * content) is what keeps two identical commands in one plan both applying; a
 * transaction sub-command then inherits `<key>:<subIndex>` inside the engine.
 */
export function deriveAiCommandIdempotencyKey(
  receiptId: string,
  index: number
): Promise<string> {
  return deriveIdempotencyKey(AI_COMMAND_KEY_PREFIX, [receiptId, String(index)])
}
