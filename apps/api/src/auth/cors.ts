import { env } from 'cloudflare:workers'
import { isDevEnvironment, type Env } from '@/env'
import { logger } from '@/observability/logger'
import { createDb } from '@/database/db'
import { tenantsService } from '@/tenants/tenants.service'
import { getCachedCorsOrigin } from '@/tenants/cors-cache'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { normalizeTenantScopedPath } from '@/tenants/tenant-path-normalizer'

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

export const CORS_ALLOWED_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS'
export const CORS_ALLOWED_HEADERS = 'Content-Type,Authorization,X-CSRF-Token'
export const CORS_MAX_AGE_SECONDS = '86400'
export const CORS_PREFLIGHT_CACHE_CONTROL = `public, max-age=${CORS_MAX_AGE_SECONDS}`

/**
 * Dev-only admin origin seed. `http://localhost:5173` is the Vite admin dev
 * server; seeding it into a *credentialed* allow-list in a deployed environment
 * hands any local application on the victim's machine a token endpoint plus
 * `/api/admin/*` read access, so it must never apply outside dev/test.
 */
export const DEV_ADMIN_CORS_DEFAULT_ORIGINS = ['http://localhost:5173'] as const

/**
 * Default (unconfigured) admin allow-list.
 *
 * Fails closed two ways:
 * - Scheme: a plain `http://` BASE_URL seed is dropped outside dev, and the
 *   localhost seed only exists when `isDevEnvironment` says so.
 * - Deployed environments with no explicit config end up with NO credentialed
 *   admin origins rather than a localhost hole.
 *
 * Throws with `normalizeConfiguredOrigin` for malformed BASE_URL — callers that
 * must not throw use the `buildSafe*` wrappers below.
 */
export function buildAdminCorsDefaultOrigins(config: Partial<Env>): string[] {
  const baseUrlOrigin = config.BASE_URL ? normalizeConfiguredOrigin(config.BASE_URL) : undefined
  const securedBaseUrlSeed =
    baseUrlOrigin && new URL(baseUrlOrigin).protocol === 'https:' ? [baseUrlOrigin] : []
  if (isDevEnvironment(config)) {
    return [...DEV_ADMIN_CORS_DEFAULT_ORIGINS, ...(baseUrlOrigin ? [baseUrlOrigin] : [])]
  }
  return securedBaseUrlSeed
}

/** Admin allow-list resolution that throws on malformed configuration. */
function resolveAdminCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  // Memoized by the raw env values it derives from: the per-request CORS
  // resolver calls this on every request, and parsing re-runs `new URL` per
  // origin. Only successes are cached (malformed config must keep throwing
  // so the live-env fallback in app.ts engages).
  const key = [
    config.ADMIN_CORS_ALLOWED_ORIGINS ?? '',
    config.CORS_ALLOWED_ORIGINS ?? '',
    config.BASE_URL ?? '',
    config.ENVIRONMENT ?? '',
  ].join('\0')
  if (adminCorsOriginsCache?.key === key) return adminCorsOriginsCache.value
  const value = parseCorsAllowedOrigins(
    config.ADMIN_CORS_ALLOWED_ORIGINS ?? config.CORS_ALLOWED_ORIGINS,
    buildAdminCorsDefaultOrigins(config)
  )
  adminCorsOriginsCache = { key, value }
  return value
}

/**
 * Hot-path accessor for the per-request resolver: returns the cached
 * allow-list instance itself instead of a copy. Callers must not mutate
 * the returned set (the resolver only calls `.has()`).
 */
export function getAdminCorsAllowedOriginsCached(config: Partial<Env>): Set<string> {
  return resolveAdminCorsAllowedOrigins(config)
}

export function buildAdminCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  // Returns a copy so callers can never mutate the cached set.
  return new Set(resolveAdminCorsAllowedOrigins(config))
}

let adminCorsOriginsCache: { key: string; value: Set<string> } | null = null
let publicCorsOriginsCache: { key: string; value: Set<string> } | null = null

function resolvePublicCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  const key = config.PUBLIC_CORS_ALLOWED_ORIGINS ?? ''
  if (publicCorsOriginsCache?.key === key) return publicCorsOriginsCache.value
  const value = parseCorsAllowedOrigins(config.PUBLIC_CORS_ALLOWED_ORIGINS, [])
  publicCorsOriginsCache = { key, value }
  return value
}

/** Hot-path accessor; see `getAdminCorsAllowedOriginsCached`. */
export function getPublicCorsAllowedOriginsCached(config: Partial<Env>): Set<string> {
  return resolvePublicCorsAllowedOrigins(config)
}

/** Public allow-list resolution that throws on malformed configuration. */
export function buildPublicCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  // Returns a copy so callers can never mutate the cached set.
  return new Set(resolvePublicCorsAllowedOrigins(config))
}

function describeCorsVariables(config: Partial<Env>, surface: 'admin' | 'public'): string {
  const names: string[] = []
  if (surface === 'admin') {
    names.push(config.ADMIN_CORS_ALLOWED_ORIGINS !== undefined ? 'ADMIN_CORS_ALLOWED_ORIGINS' : 'CORS_ALLOWED_ORIGINS')
    if (config.BASE_URL) names.push('BASE_URL')
  } else {
    names.push('PUBLIC_CORS_ALLOWED_ORIGINS')
  }
  return names.join(', ')
}

function logCorsConfigError(surface: 'admin' | 'public', variables: string, err: unknown): void {
  logger.error(`cors_${surface}_allow_list_invalid`, {
    variables,
    error: err instanceof Error ? err.message : String(err),
    fallback: 'empty allow-list',
  })
}

/**
 * Import/boot-safe admin allow-list: one bad value must not become a top-level
 * module throw (that would fail the whole worker to boot). Malformed config is
 * logged and degrades to an empty allow-list, i.e. no credentialed admin origin.
 */
export function buildSafeAdminCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  try {
    return buildAdminCorsAllowedOrigins(config)
  } catch (err) {
    logCorsConfigError('admin', describeCorsVariables(config, 'admin'), err)
    return new Set<string>()
  }
}

/** Import/boot-safe public allow-list; see `buildSafeAdminCorsAllowedOrigins`. */
export function buildSafePublicCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  try {
    return buildPublicCorsAllowedOrigins(config)
  } catch (err) {
    logCorsConfigError('public', describeCorsVariables(config, 'public'), err)
    return new Set<string>()
  }
}

// Declared above the startup snapshot consts: buildSafeHstsHeader runs at
// module evaluation, so this cache must be initialized before that call
// (a later `let` would be in the temporal dead zone and the safe wrapper
// would swallow the ReferenceError into a silently-undefined header).
let hstsHeaderCache: { key: string; value: string | undefined } | null = null

/** Import/boot-safe HSTS header; malformed HSTS_* disables the header instead of throwing. */
export function buildSafeHstsHeader(config: Partial<Env>): string | undefined {
  try {
    return buildHstsHeader(config)
  } catch (err) {
    logger.error('hsts_configuration_invalid', {
      variables: 'HSTS_MAX_AGE_SECONDS, HSTS_INCLUDE_SUBDOMAINS, HSTS_PRELOAD',
      error: err instanceof Error ? err.message : String(err),
      fallback: 'Strict-Transport-Security omitted',
    })
    return undefined
  }
}

const typedStartupEnv = (env as Partial<Env> | undefined) ?? {}

export const startupAdminCorsAllowedOrigins = buildSafeAdminCorsAllowedOrigins(typedStartupEnv)
export const startupPublicCorsAllowedOrigins = buildSafePublicCorsAllowedOrigins(typedStartupEnv)
export const startupHstsHeader = buildSafeHstsHeader(typedStartupEnv)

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

const TENANT_GRAPHQL_API_REGEX = /^\/api\/tenants\/[^/]+\/api\/graphql(?:\/|$)/
const TENANT_GRAPHQL_REGEX = /^\/api\/tenants\/[^/]+\/graphql(?:\/|$)/

export function isGraphQLEndpoint(pathname: string): boolean {
  return (
    pathname === '/api/graphql' ||
    pathname.startsWith('/api/graphql/') ||
    TENANT_GRAPHQL_API_REGEX.test(pathname) ||
    TENANT_GRAPHQL_REGEX.test(pathname)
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

export function classifyCorsSurface(pathname: string): CorsSurface {
  const normalizedPathname = normalizeTenantScopedPath(pathname)
  if (
    normalizedPathname === '/api/me' ||
    normalizedPathname === '/api/me/tenants' ||
    normalizedPathname === '/api/csrf' ||
    normalizedPathname === '/api/docs' ||
    normalizedPathname === '/api/bootstrap' ||
    normalizedPathname.startsWith('/api/bootstrap/') ||
    normalizedPathname === '/api/auth' ||
    normalizedPathname.startsWith('/api/auth/') ||
    normalizedPathname === '/api/admin' ||
    normalizedPathname.startsWith('/api/admin/') ||
    TENANT_ADMIN_CORS_REGEX.test(normalizedPathname)
  ) {
    return 'admin'
  }
  if (
    normalizedPathname === '/api/public' ||
    normalizedPathname.startsWith('/api/public/') ||
    normalizedPathname === '/api/graphql' ||
    normalizedPathname.startsWith('/api/graphql/') ||
    TENANT_PUBLIC_CORS_REGEX.test(normalizedPathname) ||
    /^\/api\/tenants\/[^/]+\/api\/graphql(?:\/|$)/.test(normalizedPathname)
  ) {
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

export function setCorsHeaders(headers: MutableHeaders, origin: string): void {
  headers['Access-Control-Allow-Origin'] = origin
  headers['Access-Control-Allow-Credentials'] = 'true'
  headers['Access-Control-Allow-Methods'] = CORS_ALLOWED_METHODS
  headers['Access-Control-Allow-Headers'] = CORS_ALLOWED_HEADERS
  headers['Access-Control-Max-Age'] = CORS_MAX_AGE_SECONDS
  headers['Cache-Control'] = CORS_PREFLIGHT_CACHE_CONTROL
  headers.Vary = 'Origin,Access-Control-Request-Method,Access-Control-Request-Headers'
}

export function toResponseHeaders(headers: MutableHeaders): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key in headers) {
    result[key] = String(headers[key])
  }
  return result
}

export function parseBooleanEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

export function buildHstsHeader(config: Partial<Env>): string | undefined {
  // Resolved per request by both security plugins; memoize on the raw env
  // triple (throws are never cached, preserving fail-loud config errors).
  const cacheKey = [
    config.HSTS_MAX_AGE_SECONDS ?? '',
    config.HSTS_INCLUDE_SUBDOMAINS ?? '',
    config.HSTS_PRELOAD ?? '',
  ].join('\0')
  if (hstsHeaderCache?.key === cacheKey) return hstsHeaderCache.value
  const value = buildHstsHeaderUncached(config)
  hstsHeaderCache = { key: cacheKey, value }
  return value
}

function buildHstsHeaderUncached(config: Partial<Env>): string | undefined {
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
