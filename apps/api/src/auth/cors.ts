import { env } from 'cloudflare:workers'
import type { Env } from '@/env'
import { isDevEnvironment } from '@/env'
import { parseBooleanEnv } from '@/shared/utils/env-flags'
import { createDb } from '@/database/db'
import { tenantsService } from '@/tenants/tenants.service'
import { getCachedCorsOrigin } from '@/tenants/cors-cache'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { normalizeTenantScopedPath } from '@/tenants/tenant-path-normalizer'
import { logger } from '@/observability/logger'

export type MutableHeaders = Record<string, string | number>
export type CorsSurface = 'admin' | 'public' | 'none'

export function isLocalHttpOrigin(url: URL): boolean {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1')
  )
}

export function normalizeConfiguredOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/$/, '')
  if (trimmed === '*' || trimmed === 'null') {
    throw new Error(`Invalid CORS origin '${origin}'`)
  }
  const parsed = new URL(trimmed)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`Invalid CORS origin '${origin}'`)
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`CORS origin must not include path, query, or hash: '${origin}'`)
  }
  if (parsed.protocol === 'http:' && !isLocalHttpOrigin(parsed)) {
    throw new Error(`HTTP CORS origin is only allowed for local development: '${origin}'`)
  }
  return parsed.origin
}

export function parseCorsAllowedOrigins(raw: string | undefined, defaults: string[] = []): Set<string> {
  if (!raw) return new Set(defaults)
  const parsed = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => normalizeConfiguredOrigin(origin))
  return new Set(parsed.length > 0 ? parsed : defaults)
}

/** Boot-safe CORS allow-list builders (MAIN parity): a malformed env value
 * must degrade to an empty allow-list with an error log, never throw at
 * module scope and take the whole worker down (R31 P2-03). */
export function buildSafeAdminCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  try {
    return parseCorsAllowedOrigins(
      config.ADMIN_CORS_ALLOWED_ORIGINS ?? config.CORS_ALLOWED_ORIGINS,
      adminCorsDefaultOrigins(config)
    )
  } catch (err) {
    logger.error('cors_admin_allow_list_invalid', {
      error: err instanceof Error ? err.message : String(err),
      fallback: 'empty allow-list',
    })
    return new Set<string>()
  }
}

export function buildSafePublicCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  try {
    return parseCorsAllowedOrigins(config.PUBLIC_CORS_ALLOWED_ORIGINS, [])
  } catch (err) {
    logger.error('cors_public_allow_list_invalid', {
      error: err instanceof Error ? err.message : String(err),
      fallback: 'empty allow-list',
    })
    return new Set<string>()
  }
}

export function buildSafeHstsHeader(config: Partial<Env>): string | undefined {
  try {
    return buildHstsHeader(config)
  } catch (err) {
    logger.error('hsts_configuration_invalid', {
      error: err instanceof Error ? err.message : String(err),
      fallback: 'Strict-Transport-Security omitted',
    })
    return undefined
  }
}

// fallow-ignore-next-line unused-export
export const CORS_ALLOWED_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS'
// fallow-ignore-next-line unused-export
export const CORS_ALLOWED_HEADERS = 'Content-Type,Authorization,X-CSRF-Token,X-402-Require,X-402-Token'
export const CORS_EXPOSED_HEADERS = 'x-d1-session'
// fallow-ignore-next-line unused-export
export const CORS_MAX_AGE_SECONDS = '86400'
export const CORS_PREFLIGHT_CACHE_CONTROL = `public, max-age=${CORS_MAX_AGE_SECONDS}`

export const DEV_ADMIN_CORS_DEFAULT_ORIGINS = ['http://localhost:5173'] as const

/**
 * Default (unconfigured) admin allow-list seed, mirroring MAIN's fail-closed
 * posture: the localhost dev origin is seeded ONLY in dev/test environments,
 * and outside dev only an https BASE_URL origin is seeded. Previously the
 * localhost origin was seeded unconditionally, handing any local app a
 * credentialed admin origin in production.
 */
export function adminCorsDefaultOrigins(config: Partial<Env>): string[] {
  const baseUrlOrigin = config.BASE_URL ? normalizeConfiguredOrigin(config.BASE_URL) : undefined
  if (isDevEnvironment(config)) {
    return [...DEV_ADMIN_CORS_DEFAULT_ORIGINS, ...(baseUrlOrigin ? [baseUrlOrigin] : [])]
  }
  return baseUrlOrigin && new URL(baseUrlOrigin).protocol === 'https:' ? [baseUrlOrigin] : []
}

const typedStartupEnv = (env as Partial<Env> | undefined) ?? {}

// R32 P2 (FORK-F1): boot-safe startup snapshots — the throwing parse here
// defeated the R31 buildSafe* app startup (one typo origin bricked the worker).
const startupAdminCorsAllowedOrigins = buildSafeAdminCorsAllowedOrigins(typedStartupEnv)
const startupPublicCorsAllowedOrigins = buildSafePublicCorsAllowedOrigins(typedStartupEnv)

const normalizeOriginCache = new Map<string, string>()
const NORMALIZE_ORIGIN_CACHE_MAX = 500

export function normalizeOrigin(origin: string): string {
  // Bounded memo by trimmed input: the per-request resolver normalizes the
  // same Origin header repeatedly, and `new URL` per request is pure waste
  // (the result depends only on the input string).
  const trimmed = origin.trim()
  const cached = normalizeOriginCache.get(trimmed)
  if (cached !== undefined) return cached
  let normalized: string
  try {
    normalized = new URL(trimmed).origin
  } catch {
    normalized = trimmed.replace(/\/+$/, '')
  }
  if (normalizeOriginCache.size >= NORMALIZE_ORIGIN_CACHE_MAX) normalizeOriginCache.clear()
  normalizeOriginCache.set(trimmed, normalized)
  return normalized
}

const MAX_PARSED_ORIGINS_CACHE_SIZE = 500
const parsedOriginsCache = new Map<string, Set<string>>()

export function __resetParsedOriginsCacheForTests(): void {
  parsedOriginsCache.clear()
}

export function getParsedOrigins(configured: string): Set<string> {
  let cached = parsedOriginsCache.get(configured)
  if (cached) {
    parsedOriginsCache.delete(configured)
    parsedOriginsCache.set(configured, cached)
    return cached
  }

  const set = new Set<string>()
  const origins = configured.split(',').map((o) => o.trim()).filter(Boolean)
  for (const item of origins) {
    set.add(normalizeOrigin(item))
  }
  if (parsedOriginsCache.size >= MAX_PARSED_ORIGINS_CACHE_SIZE) {
    const oldestKey = parsedOriginsCache.keys().next().value
    if (oldestKey) parsedOriginsCache.delete(oldestKey)
  }
  parsedOriginsCache.set(configured, set)
  return set
}

export function matchesConfiguredCorsOrigin(configured: string, candidateOrigin: string): boolean {
  const normalizedCandidate = normalizeOrigin(candidateOrigin)
  return getParsedOrigins(configured).has(normalizedCandidate)
}

export function isGraphQLEndpoint(pathname: string): boolean {
  return (
    pathname === '/api/graphql' ||
    pathname.startsWith('/api/graphql/') ||
    /^\/api\/tenants\/[^/]+\/api\/graphql(?:\/|$)/.test(pathname) ||
    /^\/api\/tenants\/[^/]+\/graphql(?:\/|$)/.test(pathname)
  )
}

export function applyApiSecurityHeaders(headers: MutableHeaders, pathname: string): void {
  headers['X-Content-Type-Options'] = 'nosniff'
  headers['X-Frame-Options'] = 'DENY'
  headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'
  headers['Permissions-Policy'] = 'camera=(), microphone=(), geolocation=()'
  if (pathname.startsWith('/api/')) {
    if (isGraphQLEndpoint(pathname)) {
      headers['Content-Security-Policy'] =
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://unpkg.com; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com; frame-ancestors 'none'"
    } else {
      headers['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'none'"
    }
  }
}

const TENANT_ADMIN_CORS_REGEX = /^\/api\/tenants\/[^/]+\/api\/admin(?:\/|$)/
const TENANT_PUBLIC_CORS_REGEX = /^\/api\/tenants\/[^/]+\/api\/public(?:\/|$)/
const TENANT_GRAPHQL_CORS_REGEX = /^\/api\/tenants\/[^/]+\/api\/graphql(?:\/|$)/

const ADMIN_CORS_EXACT_PATHS = ['/api/me', '/api/csrf', '/api/docs']
const ADMIN_CORS_NESTED_PATHS = ['/api/bootstrap', '/api/auth', '/api/admin']
const PUBLIC_CORS_NESTED_PATHS = ['/api/public', '/api/graphql']

function matchesNestedCorsPath(pathname: string, paths: readonly string[]): boolean {
  return paths.some((path) => pathname === path || pathname.startsWith(`${path}/`))
}

export function classifyCorsSurface(pathname: string): CorsSurface {
  const normalizedPathname = normalizeTenantScopedPath(pathname)
  const isAdminSurface =
    ADMIN_CORS_EXACT_PATHS.includes(normalizedPathname) ||
    matchesNestedCorsPath(normalizedPathname, ADMIN_CORS_NESTED_PATHS) ||
    TENANT_ADMIN_CORS_REGEX.test(normalizedPathname)
  if (isAdminSurface) {
    return 'admin'
  }
  const isPublicTenantSurface =
    TENANT_PUBLIC_CORS_REGEX.test(normalizedPathname) || TENANT_GRAPHQL_CORS_REGEX.test(normalizedPathname)
  if (matchesNestedCorsPath(normalizedPathname, PUBLIC_CORS_NESTED_PATHS) || isPublicTenantSurface) {
    return 'public'
  }
  return 'none'
}

export async function resolveAllowedCorsOrigin(
  request: Request,
  pathname: string,
  options?: { adminOrigins?: Set<string>; publicOrigins?: Set<string> }
): Promise<string | null> {
  const origin = request.headers.get('origin')
  if (!origin) return null
  const normalizedOrigin = normalizeOrigin(origin)
  const corsSurface = classifyCorsSurface(pathname)
  if (corsSurface === 'none') return null

  const adminOrigins = options?.adminOrigins ?? startupAdminCorsAllowedOrigins
  const publicOrigins = options?.publicOrigins ?? startupPublicCorsAllowedOrigins

  if (corsSurface === 'admin') {
    return adminOrigins.has(normalizedOrigin) ? origin : null
  }

  const tenantSlug = extractTenantSlug(pathname)

  if (tenantSlug) {
    const corsOrigin = await getCachedCorsOrigin(tenantSlug, async (slug) => {
      const db = createDb((env as Env).DB)
      const tenantResult = await tenantsService.findByIdOrSlug(db, slug)
      return tenantResult.success ? (tenantResult.data.corsOrigin ?? null) : null
    })

    if (corsOrigin) {
      return matchesConfiguredCorsOrigin(corsOrigin, origin) ? origin : null
    }
  }

  return publicOrigins.has(normalizedOrigin) ? origin : null
}

export function setCorsHeaders(
  headers: MutableHeaders,
  origin: string,
  options?: { isPreflight?: boolean }
): void {
  headers['Access-Control-Allow-Origin'] = origin
  headers['Access-Control-Allow-Credentials'] = 'true'
  headers['Access-Control-Allow-Methods'] = CORS_ALLOWED_METHODS
  headers['Access-Control-Allow-Headers'] = CORS_ALLOWED_HEADERS
  headers['Access-Control-Expose-Headers'] = CORS_EXPOSED_HEADERS
  headers['Access-Control-Max-Age'] = CORS_MAX_AGE_SECONDS
  // R40 PE-3 (MAIN parity): the preflight cache lifetime must NEVER land
  // on ordinary responses — handlers without their own Cache-Control
  // inherited public,max-age=86400 with no Cookie/Auth in Vary, letting
  // shared caches cross-serve personalized responses.
  if (options?.isPreflight) {
    headers['Cache-Control'] = CORS_PREFLIGHT_CACHE_CONTROL
  }
  headers.Vary = 'Origin,Access-Control-Request-Method,Access-Control-Request-Headers'
}

export function toResponseHeaders(headers: MutableHeaders): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key in headers) {
    result[key] = String(headers[key])
  }
  return result
}

export { parseBooleanEnv }

export function buildHstsHeader(config: Partial<Env>): string | undefined {
  const rawMaxAge = config.HSTS_MAX_AGE_SECONDS
  if (!rawMaxAge) return undefined
  const maxAge = Number.parseInt(rawMaxAge, 10)
  if (!Number.isFinite(maxAge) || maxAge < 0) {
    throw new Error('HSTS_MAX_AGE_SECONDS must be a non-negative integer')
  }
  const includeSubDomains = parseBooleanEnv(config.HSTS_INCLUDE_SUBDOMAINS)
  const preload = parseBooleanEnv(config.HSTS_PRELOAD)
  if (preload && (!includeSubDomains || maxAge < 31_536_000)) {
    throw new Error(
      'HSTS_PRELOAD requires HSTS_INCLUDE_SUBDOMAINS=true and HSTS_MAX_AGE_SECONDS >= 31536000'
    )
  }
  return [
    `max-age=${maxAge}`,
    includeSubDomains ? 'includeSubDomains' : undefined,
    preload ? 'preload' : undefined,
  ]
    .filter(Boolean)
    .join('; ')
}
