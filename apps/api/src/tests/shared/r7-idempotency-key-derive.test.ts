/**
 * ROUND 7 FINDING 1 support — the shared key helpers are the only place an
 * idempotency key's length is decided, so the bound has to be tested at the
 * helper rather than trusted from the call sites.
 *
 * The failure mode this pins is the quiet one: an over-long key that is dropped
 * instead of rejected leaves the retry looking idempotent to its caller while the
 * engine mints a fresh `crypto.randomUUID()` command id and re-applies the
 * mutation. `resolveIdempotencyKey` already returns an `error` for that case;
 * `deriveIdempotencyKey` is the server-derived counterpart and must never be
 * looser.
 */
import { describe, expect, it } from 'bun:test'
import {
  AI_COMMAND_KEY_PREFIX,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_DERIVED_RESERVE,
  deriveAiCommandIdempotencyKey,
  deriveIdempotencyKey,
  resolveIdempotencyKey,
} from '@/shared/utils/idempotency-key'

function source(key?: string) {
  const headers: Record<string, string | undefined> = { 'idempotency-key': key }
  return {
    headers,
    request: { headers: new Headers(key ? { 'idempotency-key': key } : {}) } as unknown as Request,
  }
}

describe('resolveIdempotencyKey (existing contract, not weakened)', () => {
  it('accepts a key at exactly the bound', () => {
    const key = 'k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH)
    expect(resolveIdempotencyKey(source(key), key)).toEqual({ key })
  })

  it('reports an over-long key instead of silently dropping it', () => {
    const outcome = resolveIdempotencyKey(source('k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1)))
    expect(outcome.key).toBeUndefined()
    expect(outcome.error).toContain(String(IDEMPOTENCY_KEY_MAX_LENGTH))
  })
})

describe('deriveIdempotencyKey (server-derived)', () => {
  it('returns the plain joined key while it fits the budget', async () => {
    expect(await deriveIdempotencyKey('ai-cmd', ['rcpt_1', '0'])).toBe('ai-cmd:rcpt_1:0')
  })

  it('collapses an over-long candidate into a deterministic digest slot', async () => {
    const long = 'x'.repeat(300)
    const first = await deriveIdempotencyKey('ai-cmd', [long, '0'])
    const second = await deriveIdempotencyKey('ai-cmd', [long, '0'])

    // Same inputs => same key in every isolate, or the retry misses its slot.
    expect(first).toBe(second)
    expect(first.startsWith(`${AI_COMMAND_KEY_PREFIX}:`)).toBe(true)
    expect(first.length).toBeLessThanOrEqual(
      IDEMPOTENCY_KEY_MAX_LENGTH - IDEMPOTENCY_KEY_DERIVED_RESERVE
    )
    // The collapse is lossy on purpose, so it must be attributable to the digest
    // form rather than a truncation of the readable form.
    expect(first).not.toBe(`ai-cmd:${long}:0`)
    expect(/^[a-f0-9]{64}$/.test(first.slice(AI_COMMAND_KEY_PREFIX.length + 1))).toBe(true)
  })

  it('never returns "no key" — an unusable prefix throws instead of degrading', async () => {
    await expect(deriveIdempotencyKey('p'.repeat(300), ['a', '0'])).rejects.toThrow(
      /exceeds the \d+-character budget/
    )
  })

  it('reserves room for the `:subIndex` suffix a keyed transaction appends', async () => {
    const boundary = IDEMPOTENCY_KEY_MAX_LENGTH - IDEMPOTENCY_KEY_DERIVED_RESERVE
    const fits = await deriveIdempotencyKey('ai-cmd', [`rcpt_${'y'.repeat(36)}`, '0'])
    expect(fits.length).toBeLessThanOrEqual(boundary)
    // The sub key the engine would build from it stays inside the hard bound.
    expect(`${fits}:0`.length).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
  })
})

describe('deriveAiCommandIdempotencyKey', () => {
  it('is position-based: slots of the same plan are distinct and stable', async () => {
    const receiptId = `rcpt_${crypto.randomUUID()}`
    const [a0, a1, again0] = await Promise.all([
      deriveAiCommandIdempotencyKey(receiptId, 0),
      deriveAiCommandIdempotencyKey(receiptId, 1),
      deriveAiCommandIdempotencyKey(receiptId, 0),
    ])

    expect(a0).toBe(`ai-cmd:${receiptId}:0`)
    expect(a0).toBe(again0)
    expect(a0).not.toBe(a1)
    // Leaves the engine room for one `${key}:${subIndex}` suffix per slot.
    expect(a0.length + 8).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
  })

  it('namespaces by receipt so two plans with identical content never share a slot', async () => {
    const one = await deriveAiCommandIdempotencyKey('rcpt_one', 0)
    const two = await deriveAiCommandIdempotencyKey('rcpt_two', 0)
    expect(one).not.toBe(two)
  })
})
