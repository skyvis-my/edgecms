import { slug as slugSchema } from '@/shared/schemas/common'

const TENANT_PATH_PREFIX = '/api/tenants/'

/**
 * Tenant slugs are checked against the WRITER's own grammar before they
 * may name anything (MAIN parity): `shared/schemas/common.ts` slug,
 * the same pattern enforced on create/update. A slug outside it
 * cannot exist in the table. The segment doubles as privileged input
 * (rate-limit bucket scope and a D1 findBySlug), so unvalidated
 * segments minted one bucket per guess and probed existence.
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
