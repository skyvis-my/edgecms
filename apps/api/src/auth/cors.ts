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
export function buildAdminCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  return parseCorsAllowedOrigins(
    config.ADMIN_CORS_ALLOWED_ORIGINS ?? config.CORS_ALLOWED_ORIGINS,
    buildAdminCorsDefaultOrigins(config)
  )
}

/** Public allow-list resolution that throws on malformed configuration. */
export function buildPublicCorsAllowedOrigins(config: Partial<Env>): Set<string> {
  return parseCorsAllowedOrigins(config.PUBLIC_CORS_ALLOWED_ORIGINS, [])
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

export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim()
  try {
    return new URL(trimmed).origin
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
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
