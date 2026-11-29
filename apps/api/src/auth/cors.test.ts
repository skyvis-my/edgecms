import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'

type CorsModule = typeof import('./cors')
type MutableHeaders = Record<string, string | number>

// Mutable `cloudflare:workers` env holder (same pattern as
// api-security.plugin.test.ts): the startup allow-list snapshot is built at
// module scope, so each case needs a *fresh* evaluation of ./cors.
const workerEnv: Record<string, unknown> = {}
;(globalThis as Record<string, unknown>).__corsTestEnv = workerEnv

vi.mock('cloudflare:workers', () => ({
  env: (globalThis as Record<string, unknown>).__corsTestEnv,
}))

// Monotonic token: Date.now() alone can collide inside one millisecond and hand
// back a cached module (i.e. another case's startup snapshot).
let importSeq = 0

async function importCorsFresh(env: Record<string, unknown>): Promise<CorsModule> {
  for (const key of Object.keys(workerEnv)) delete workerEnv[key]
  Object.assign(workerEnv, env)
  importSeq += 1
  return await import(`./cors?bypass=${importSeq}-${Date.now()}`)
}

function adminPreflight(origin: string): Request {
  return new Request('http://localhost/api/admin/entries', {
    method: 'OPTIONS',
    headers: { origin },
  })
}

let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  errorSpy.mockRestore()
})

function loggedErrors(): string {
  return errorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')
}

describe('admin allow-list defaults fail closed on scheme and environment', () => {
  it('production with no configured allow-list admits no admin origin', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'production' })
    expect(cors.buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'production' }).size).toBe(0)
    expect(cors.buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'production' }).has('http://localhost:5173')).toBe(false)
    expect(Array.from(cors.startupAdminCorsAllowedOrigins)).toEqual([])
  })

  it('staging with no configured allow-list admits no admin origin', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'staging' })
    const origins = cors.buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'staging' })
    expect(origins.has('http://localhost:5173')).toBe(false)
    expect(origins.size).toBe(0)
    expect(Array.from(cors.startupAdminCorsAllowedOrigins)).toEqual([])
  })

  it('keeps the localhost dev default for development and marker-less test runs', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'development' })
    expect(cors.buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'development' }).has('http://localhost:5173')).toBe(true)
    expect(cors.buildAdminCorsAllowedOrigins({}).has('http://localhost:5173')).toBe(true)
    expect(cors.buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'test' }).has('http://localhost:5173')).toBe(true)
    expect(cors.startupAdminCorsAllowedOrigins.has('http://localhost:5173')).toBe(true)
  })

  it('never seeds a plain http BASE_URL outside dev, but still seeds an https one', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'production' })

    const withHttpBase = cors.buildAdminCorsAllowedOrigins({
      ENVIRONMENT: 'production',
      BASE_URL: 'http://localhost:8787',
    })
    expect(withHttpBase.size).toBe(0)

    const withHttpsBase = cors.buildAdminCorsAllowedOrigins({
      ENVIRONMENT: 'production',
      BASE_URL: 'https://admin.example.com/',
    })
    expect(withHttpsBase.has('https://admin.example.com')).toBe(true)
    expect(withHttpsBase.has('http://localhost:5173')).toBe(false)

    const devWithHttpBase = cors.buildAdminCorsAllowedOrigins({
      ENVIRONMENT: 'development',
      BASE_URL: 'http://localhost:8787',
    })
    expect(devWithHttpBase.has('http://localhost:8787')).toBe(true)
    expect(devWithHttpBase.has('http://localhost:5173')).toBe(true)
  })

  it('honours explicit configuration exactly as before (ADMIN_ wins over legacy CORS_)', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'production' })

    expect(
      cors.buildAdminCorsAllowedOrigins({
        ENVIRONMENT: 'production',
        ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
        CORS_ALLOWED_ORIGINS: 'https://legacy.example.com',
      })
    ).toEqual(new Set(['https://admin.example.com']))

    expect(
      cors.buildAdminCorsAllowedOrigins({
        ENVIRONMENT: 'production',
        CORS_ALLOWED_ORIGINS: 'https://legacy.example.com',
      })
    ).toEqual(new Set(['https://legacy.example.com']))

    expect(
      cors.buildPublicCorsAllowedOrigins({
        ENVIRONMENT: 'production',
        PUBLIC_CORS_ALLOWED_ORIGINS: 'https://site.example.com',
      })
    ).toEqual(new Set(['https://site.example.com']))
    expect(cors.buildPublicCorsAllowedOrigins({ ENVIRONMENT: 'production' }).size).toBe(0)
  })
})

describe('credentialed admin resolution through the boot snapshot', () => {
  it('does not emit Access-Control-Allow-Credentials for localhost in production', async () => {
    const cors = await importCorsFresh({ ENVIRONMENT: 'production' })
    const allowed = await cors.resolveAllowedCorsOrigin(adminPreflight('http://localhost:5173'), '/api/admin/entries')
    expect(allowed).toBeNull()

    const headers: MutableHeaders = {}
    if (allowed) cors.setCorsHeaders(headers, allowed)
    expect(headers['Access-Control-Allow-Origin']).toBeUndefined()
    expect(headers['Access-Control-Allow-Credentials']).toBeUndefined()
  })

  it('accepts localhost in dev and configured https origins in production', async () => {
    const devCors = await importCorsFresh({ ENVIRONMENT: 'development' })
    expect(
      await devCors.resolveAllowedCorsOrigin(adminPreflight('http://localhost:5173'), '/api/admin/entries')
    ).toBe('http://localhost:5173')

    const prodCors = await importCorsFresh({
      ENVIRONMENT: 'production',
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
    })
    expect(
      await prodCors.resolveAllowedCorsOrigin(adminPreflight('https://admin.example.com'), '/api/admin/entries')
    ).toBe('https://admin.example.com')
    expect(
      await prodCors.resolveAllowedCorsOrigin(adminPreflight('http://localhost:5173'), '/api/admin/entries')
    ).toBeNull()
  })
})

describe('import-time CORS/HSTS hardening (a bad value must not throw at module scope)', () => {
  it('malformed ADMIN_CORS_ALLOWED_ORIGINS degrades to an empty allow-list and names the variable', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      ADMIN_CORS_ALLOWED_ORIGINS: 'not a url',
    })
    expect(cors.startupAdminCorsAllowedOrigins.size).toBe(0)
    expect(
      await cors.resolveAllowedCorsOrigin(adminPreflight('http://localhost:5173'), '/api/admin/entries')
    ).toBeNull()
    expect(loggedErrors()).toContain('ADMIN_CORS_ALLOWED_ORIGINS')
  })

  it('wildcard CORS_ALLOWED_ORIGINS is refused instead of trusting every origin', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      CORS_ALLOWED_ORIGINS: '*',
    })
    expect(cors.startupAdminCorsAllowedOrigins.size).toBe(0)
    const headers: MutableHeaders = {}
    const allowed = await cors.resolveAllowedCorsOrigin(adminPreflight('https://evil.example.com'), '/api/admin/entries')
    expect(allowed).toBeNull()
    if (allowed) cors.setCorsHeaders(headers, allowed)
    expect(headers['Access-Control-Allow-Credentials']).toBeUndefined()
    expect(loggedErrors()).toContain('CORS_ALLOWED_ORIGINS')
  })

  it('malformed BASE_URL cannot prevent the worker from booting', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      BASE_URL: 'https://admin.example.com/preview',
    })
    expect(cors.startupAdminCorsAllowedOrigins.size).toBe(0)
    expect(loggedErrors()).toContain('BASE_URL')
  })

  it('malformed PUBLIC_CORS_ALLOWED_ORIGINS does not blank the admin allow-list', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
      PUBLIC_CORS_ALLOWED_ORIGINS: 'ftp://site.example.com',
    })
    expect(cors.startupPublicCorsAllowedOrigins.size).toBe(0)
    expect(cors.startupAdminCorsAllowedOrigins).toEqual(new Set(['https://admin.example.com']))
    expect(loggedErrors()).toContain('PUBLIC_CORS_ALLOWED_ORIGINS')
  })

  it('malformed HSTS configuration disables the header instead of throwing', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      HSTS_MAX_AGE_SECONDS: 'not-a-number',
    })
    expect(cors.startupHstsHeader).toBeUndefined()
    expect(loggedErrors()).toContain('HSTS_MAX_AGE_SECONDS')

    const preloadCors = await importCorsFresh({
      ENVIRONMENT: 'production',
      HSTS_MAX_AGE_SECONDS: '31536000',
      HSTS_PRELOAD: 'true',
    })
    expect(preloadCors.startupHstsHeader).toBeUndefined()
  })

  it('valid HSTS configuration still produces the header at module scope', async () => {
    const cors = await importCorsFresh({
      ENVIRONMENT: 'production',
      HSTS_MAX_AGE_SECONDS: '31536000',
      HSTS_INCLUDE_SUBDOMAINS: 'true',
      HSTS_PRELOAD: 'true',
    })
    expect(cors.startupHstsHeader).toBe('max-age=31536000; includeSubDomains; preload')
  })
})
