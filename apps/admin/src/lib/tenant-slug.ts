/**
 * Tenant slug shape, shared by every boundary that accepts a slug.
 *
 * Lives in its own module on purpose: `tenant-storage.ts` is partially mocked in
 * existing suites, so validating helpers exported from it cannot be imported by
 * `eden-client.ts`. Ticket 7: fork port of MAIN's boundary validation — every
 * slug source (storage, switch events, explicit callers) is revalidated at the
 * request boundary so an unvalidated value never reaches `x-tenant` or the
 * tenant path segment.
 */
export const TENANT_SLUG_PATTERN = /^[a-z0-9-]+$/

export function isValidTenantSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && TENANT_SLUG_PATTERN.test(slug)
}
