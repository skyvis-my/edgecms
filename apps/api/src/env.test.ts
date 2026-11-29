/**
 * Boot-time binding validation (runtime-deploy fix #5).
 * Deployed environments must fail fast on missing D1/KV/R2/ASSETS bindings;
 * dev/test fixtures stay relaxed.
 */
import { describe, expect, it } from 'bun:test'
import {
  isDevEnvironment,
  validateEnvBindings,
  REQUIRED_ENV_BINDINGS,
  type Env,
} from './env'

function fullBindings(): Partial<Env> {
  return {
    DB: {} as D1Database,
    CACHE: {} as KVNamespace,
    MEDIA: {} as R2Bucket,
    ASSETS: { fetch: () => Promise.resolve(new Response()) } as unknown as Fetcher,
  }
}

describe('isDevEnvironment', () => {
  it('treats unset marker as dev (bare tests / local tooling)', () => {
    expect(isDevEnvironment(undefined)).toBe(true)
    expect(isDevEnvironment({})).toBe(true)
  })

  it('recognizes dev markers case-insensitively', () => {
    for (const marker of ['development', 'dev', 'local', 'test', 'Development', ' TEST ']) {
      expect(isDevEnvironment({ ENVIRONMENT: marker })).toBe(true)
    }
  })

  it('treats staging/production as deployed', () => {
    expect(isDevEnvironment({ ENVIRONMENT: 'staging' })).toBe(false)
    expect(isDevEnvironment({ ENVIRONMENT: 'production' })).toBe(false)
  })
})

describe('validateEnvBindings', () => {
  it('is a no-op in dev even with no bindings', () => {
    expect(() => validateEnvBindings({ ENVIRONMENT: 'development' })).not.toThrow()
    expect(() => validateEnvBindings({})).not.toThrow()
  })

  it('passes in production when all required bindings exist', () => {
    expect(() =>
      validateEnvBindings({ ENVIRONMENT: 'production', ...fullBindings() })
    ).not.toThrow()
  })

  it('fails fast in production listing every missing binding', () => {
    expect(() => validateEnvBindings({ ENVIRONMENT: 'production' })).toThrow(
      /Missing required Cloudflare bindings: DB, CACHE, MEDIA, ASSETS/
    )
  })

  it('fails fast in staging on partial bindings', () => {
    const env = { ENVIRONMENT: 'staging', DB: {} as D1Database, CACHE: {} as KVNamespace }
    expect(() => validateEnvBindings(env)).toThrow(/MEDIA, ASSETS/)
    expect(() => validateEnvBindings(env)).toThrow(/env\.staging/)
  })

  it('covers exactly the D1/KV/R2/ASSETS bindings', () => {
    expect([...REQUIRED_ENV_BINDINGS]).toEqual(['DB', 'CACHE', 'MEDIA', 'ASSETS'])
  })
})