/**
 * Boot-time binding validation (runtime-deploy fix #5).
 * Deployed environments must fail fast on missing D1/KV/R2/ASSETS bindings and
 * on missing cron-critical bindings (WEBHOOK_QUEUE/PUBLISH_SCHEDULER);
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
    WEBHOOK_QUEUE: {} as Queue,
    PUBLISH_SCHEDULER: {} as DurableObjectNamespace,
  }
}

describe('isDevEnvironment', () => {
  it('refuses an unset marker (fail closed; dev needs an explicit marker)', () => {
    expect(isDevEnvironment(undefined)).toBe(false)
    expect(isDevEnvironment({})).toBe(false)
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

  it('covers exactly the D1/KV/R2/ASSETS + cron-critical sweep bindings', () => {
    expect([...REQUIRED_ENV_BINDINGS]).toEqual([
      'DB',
      'CACHE',
      'MEDIA',
      'ASSETS',
      'WEBHOOK_QUEUE',
      'PUBLISH_SCHEDULER',
    ])
  })

  it('fails fast in production when only the webhook queue binding is missing', () => {
    const { WEBHOOK_QUEUE: _omit, ...rest } = fullBindings()
    expect(() => validateEnvBindings({ ENVIRONMENT: 'production', ...rest })).toThrow(
      /Missing required Cloudflare bindings: WEBHOOK_QUEUE/
    )
  })

  it('fails fast in staging when only the publish scheduler binding is missing', () => {
    const { PUBLISH_SCHEDULER: _omit, ...rest } = fullBindings()
    expect(() => validateEnvBindings({ ENVIRONMENT: 'staging', ...rest })).toThrow(
      /Missing required Cloudflare bindings: PUBLISH_SCHEDULER/
    )
  })
})