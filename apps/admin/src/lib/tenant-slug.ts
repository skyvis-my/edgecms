/**
 * Tenant slug shape, shared by every boundary that accepts a slug.
 *
 * Lives in its own module on purpose: `tenant-storage.ts` is partially mocked in
 * existing suites, so validating helpers exported from it cannot be imported by
 * `eden-client.ts`. The pattern must also stay identical to the read-side check
 * in `tenant-route.ts`, which is asserted by tenant-slug-boundary.test.ts.
 */
export const TENANT_SLUG_PATTERN = /^[a-z0-9-]+$/

export function isValidTenantSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && TENANT_SLUG_PATTERN.test(slug)
}
