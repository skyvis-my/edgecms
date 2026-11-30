/**
 * Single source of truth for the content-URL allowlist.
 *
 * Both renderers — `serializer.ts` (HTML string output) and `react.tsx` (React
 * elements) — must resolve every href/src through this module. They previously
 * carried independent copies of the rules and drifted: the AST renderer shipped
 * editor-authored `href="//evil.com"` as a live off-origin link while the HTML
 * renderer neutralised the identical value.
 */

/** Substituted for a rejected URL: same-document, inert, never navigates. */
export const INERT_URL = '#'

const ALLOWED_PREFIXES = [
  'http://',
  'https://',
  'mailto:',
  'tel:',
  '/',
  '#',
  './',
  '../',
] as const

/**
 * True only for URLs that stay inside the allowlist. Protocol-relative
 * (`//host`) and backslash (`/\host`) forms satisfy the leading-slash entry but
 * resolve to another origin, so they are rejected before the allowlist runs.
 */
export function isSafeContentUrl(trimmedUrl: string): boolean {
  if (trimmedUrl.startsWith('//') || trimmedUrl.startsWith('/\\')) return false
  return ALLOWED_PREFIXES.some((prefix) => trimmedUrl.startsWith(prefix))
}

/**
 * Resolves a raw attribute value to the URL that may be rendered.
 * Returns `null` for a non-string value (the caller renders nothing), the
 * trimmed URL when safe, or `INERT_URL` when it must be neutralised.
 * Escaping stays with the caller: HTML output must escape, React does not.
 */
export function resolveContentUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  return isSafeContentUrl(trimmed) ? trimmed : INERT_URL
}
