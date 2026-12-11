/**
 * Structural equality for JSON-shaped values (parsed payloads, entry data).
 * Key-order-insensitive, unlike the JSON.stringify comparisons it replaces,
 * and avoids serializing both operands just to discard the strings.
 */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((value, index) => deepEqualJson(value, b[index]))
  }
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  // JSON.stringify drops undefined-valued keys; mirror that so in-memory
  // payloads carrying explicit undefined fields compare equal to their
  // stored JSON round-trip (idempotency replay depends on this).
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined)
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => deepEqualJson(aRecord[key], bRecord[key]))
}
