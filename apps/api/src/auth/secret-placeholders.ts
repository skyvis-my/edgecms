// Shipped example/placeholder auth-secret values (deploy/docker/.env.example,
// k8s/helm templates, starter templates). Each is long enough to pass the
// bare >=32-char length guards, so a verbatim copy would boot a publicly
// known signing secret. Reject on sight; operators must generate their own
// (e.g. `openssl rand -hex 32`). Test fixtures intentionally use other
// values (e.g. 'test-secret-...', 'x'.repeat(32)) and are unaffected.
const PLACEHOLDER_EXACT = new Set([
  'change-me-to-a-long-random-string-at-least-32-chars',
  'change-me-to-a-long-random-string',
  'replace-with-local-dev-secret',
  'replace_with_32+_char_secret',
  'replace-with-32-char-secret',
  'change-me',
  'changeme',
  'change-me-please',
  'replace-me',
  'replaceme',
  'your-secret',
  'your-secret-here',
  'example-secret',
  'placeholder-secret',
  'default-secret',
])

const PLACEHOLDER_MARKERS = [
  'change-me',
  'changeme',
  'replace-me',
  'replace_with',
  'replace-with',
  'your-secret',
  'example-secret',
  'placeholder',
]

export function isPlaceholderAuthSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (PLACEHOLDER_EXACT.has(normalized)) return true
  return PLACEHOLDER_MARKERS.some((marker) => normalized.includes(marker))
}

export const PLACEHOLDER_AUTH_SECRET_MESSAGE =
  'must be a unique random secret (generate one, e.g. `openssl rand -hex 32`), not a shipped placeholder/example value'

/**
 * JWT_HS256_SECRET is optional (unset disables access-token minting), but
 * when configured it must be a strong, non-placeholder secret distinct from
 * BETTER_AUTH_SECRET: a weak or publicly known value makes every access
 * token forgeable, including super-admin (`sa`) claims.
 */
export function assertOptionalJwtHs256Secret(
  secret: string | undefined,
  betterAuthSecret?: string,
): void {
  const trimmed = secret?.trim()
  if (!trimmed) return
  if (trimmed.length < 32) {
    throw new Error('JWT_HS256_SECRET must be at least 32 characters when configured')
  }
  if (isPlaceholderAuthSecret(trimmed)) {
    throw new Error(`JWT_HS256_SECRET ${PLACEHOLDER_AUTH_SECRET_MESSAGE}`)
  }
  if (betterAuthSecret?.trim() && betterAuthSecret.trim() === trimmed) {
    throw new Error('JWT_HS256_SECRET must differ from BETTER_AUTH_SECRET')
  }
}
