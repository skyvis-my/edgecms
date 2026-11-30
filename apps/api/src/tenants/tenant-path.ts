import { slug as slugSchema } from '@/shared/schemas/common'

const TENANT_PATH_PREFIX = '/api/tenants/'

/**
 * Tenant slugs are checked against the WRITER's own grammar before they may name
 * anything: `shared/schemas/common.ts:34`, the same pattern enforced on create
 * and update at `tenants.service.ts:72-74`. This is not a new regex — a slug
 * outside it cannot exist in the table.
 *
 * The check belongs here because a path segment doubles as privileged input:
 * it is the rate-limit bucket scope (`api-security.plugin.ts:174` -> `:255`,
 * `getRateLimitKey` tenantScope) and it reaches a D1 `findBySlug`
 * (`tenant.middleware.ts`). Unvalidated, `GET /api/tenants/<guess>/...` minted
 * one bucket per guess and probed existence at the same time.
 */
export function isValidTenantSlug(value: string): boolean {
  return typeof slugSchema(value) === 'string'
}

export function extractTenantSlug(pathname: string): string | undefined {
  if (!pathname.startsWith(TENANT_PATH_PREFIX)) return undefined
  const start = TENANT_PATH_PREFIX.length
  const slashIndex = pathname.indexOf('/', start)
  const slug = slashIndex === -1 ? pathname.slice(start) : pathname.slice(start, slashIndex)
  return slug && isValidTenantSlug(slug) ? slug : undefined
}
