/**
 * r3-env-trust-defaults / D2 + D2b + D3
 *
 * `isDevEnvironment` is the predicate that unlocks localhost trusted origins
 * (auth.ts, cors.ts, rbac.ts, auth.middleware.ts, tenant.middleware.ts,
 * mcp.controller.ts) and boot binding validation. An absent marker must not
 * grant dev privileges. Boot relaxation for unmarked unit-test fixtures is a
 * separate concern and stays relaxed on purpose (see validateEnvBindings).
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { isDevEnvironment, validateEnvBindings, type Env } from '../../env'

const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
]

const betterAuthMock = mock(() => ({
  handler: mock(() => new Response('ok')),
  api: { getSession: mock(async () => null) },
}))
mock.module('better-auth', () => ({ betterAuth: betterAuthMock }))
mock.module('better-auth/adapters/drizzle', () => ({ drizzleAdapter: mock(() => ({ adapter: true })) }))
mock.module('drizzle-orm/d1', () => ({ drizzle: mock(() => ({ db: true })) }))

const { createAuth } = await import(`../../auth/auth?bypass=${Date.now()}`)

function trustedOriginsFor(env: Partial<Env>): string[] {
  betterAuthMock.mockClear()
  createAuth({} as D1Database, {
    baseURL: 'https://cms.example.com',
    secret: 'test-secret-at-least-32-characters',
    allowDevOrigins: isDevEnvironment(env),
  })
  const call = betterAuthMock.mock.calls[0] as [{ trustedOrigins?: string[] }] | undefined
  if (!call) throw new Error('expected betterAuth to have been called')
  return call[0].trustedOrigins ?? []
}

describe('isDevEnvironment fails closed on an unrecognised marker', () => {
  it('refuses an absent or blank environment marker', () => {
    expect(isDevEnvironment(undefined)).toBe(false)
    expect(isDevEnvironment({})).toBe(false)
    expect(isDevEnvironment({ ENVIRONMENT: '' })).toBe(false)
    expect(isDevEnvironment({ ENVIRONMENT: '   ' })).toBe(false)
    expect(isDevEnvironment({ ENVIRONMENT: undefined })).toBe(false)
  })

  it('refuses near-miss and unrecognised markers', () => {
    for (const marker of ['Prod', 'prod', 'prod2', 'develop', 'staging', 'production', 'QA', '']) {
      expect(isDevEnvironment({ ENVIRONMENT: marker })).toBe(false)
    }
  })

  it('still recognises genuine development markers (local loop preserved)', () => {
    for (const marker of ['development', 'dev', 'local', 'test', 'Development', ' TEST ']) {
      expect(isDevEnvironment({ ENVIRONMENT: marker })).toBe(true)
    }
  })
})

describe('dev privileges unlocked by the marker', () => {
  beforeEach(() => betterAuthMock.mockClear())

  it('does not trust localhost origins when the marker is absent', () => {
    const origins = trustedOriginsFor({})
    for (const devOrigin of DEV_ORIGINS) {
      expect(origins).not.toContain(devOrigin)
    }
    expect(origins).toEqual(['https://cms.example.com'])
  })

  it('does not trust localhost origins in production or staging', () => {
    for (const marker of ['production', 'staging', 'Prod']) {
      const origins = trustedOriginsFor({ ENVIRONMENT: marker })
      expect(origins).not.toContain('http://localhost:5173')
      expect(origins).not.toContain('http://localhost:8787')
    }
  })

  it('trusts localhost origins for an explicit development marker', () => {
    const origins = trustedOriginsFor({ ENVIRONMENT: 'development' })
    for (const devOrigin of DEV_ORIGINS) {
      expect(origins).toContain(devOrigin)
    }
  })
})

describe('validateEnvBindings keeps its dev/test relaxation', () => {
  it('stays relaxed for unmarked unit-test and local-tooling fixtures', () => {
    expect(() => validateEnvBindings({})).not.toThrow()
    expect(() => validateEnvBindings({ ENVIRONMENT: 'development' })).not.toThrow()
    expect(() => validateEnvBindings(undefined)).not.toThrow()
  })

  it('fails fast for a marked deployed environment with missing bindings', () => {
    expect(() => validateEnvBindings({ ENVIRONMENT: 'production' })).toThrow(
      /Missing required Cloudflare bindings/
    )
    expect(() => validateEnvBindings({ ENVIRONMENT: 'Prod' })).toThrow(
      /Missing required Cloudflare bindings/
    )
  })
})
