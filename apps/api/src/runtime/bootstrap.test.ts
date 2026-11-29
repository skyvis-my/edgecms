/**
 * Worker bootstrap race + retry regression (runtime-deploy fix #4).
 *
 * Hypotheses covered:
 * - H1: concurrent first requests must share ONE in-flight bootstrap, not skip
 *   initialization because a flag was flipped before the await.
 * - H2: a failed bootstrap must not self-poison the isolate; the next request
 *   retries and can succeed.
 * - H3: bootstrap must not install the per-increment KV metric sink.
 * - H4: deployed envs fail fast on missing bindings at boot.
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Env } from '@/env'

const mockWorkerEnv = {
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
} as unknown as Env

mock.module('cloudflare:workers', () => ({ env: mockWorkerEnv }))

// When workspace deps are not installed (elysia unresolvable), stub the heavy
// controller/plugin-loader chains so the bootstrap promise semantics stay
// testable. With deps installed the REAL modules load and no stubs are
// registered, so this file cannot leak mocks into other test files in CI.
let depsAvailable = true
try {
  await import('elysia')
} catch {
  depsAvailable = false
}
if (!depsAvailable) {
  mock.module('@/commands/commands.controller', () => ({
    initializeWebhookProducerIfNeeded: () => {},
  }))
  mock.module('@/plugins/plugin-loader', () => ({
    reloadConfiguredPlugins: async () => undefined,
    getLoadedPlugins: () => [],
  }))
}

const { bootstrapApp, ensureWorkerBootstrapped, resetWorkerBootstrapStateForTests } =
  await import('./bootstrap')
const { pluginRegistry } = await import('@/plugins/plugin-registry')

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
    // Makes bootstrapApp call registry.setHookTimeoutMs — our execution counter.
    EDGE_PLUGIN_HOOK_TIMEOUT_MS: '1500',
    ...overrides,
  } as Env
}

let bootstrapRuns = 0
// With real deps, one successful bootstrapApp calls setHookTimeoutMs twice:
// directly (bootstrap.ts) and via createPluginRegistry during plugin reload
// (plugin-loader.ts). With stubbed deps the reload is a no-op, so once.
const callsPerBootstrapRun = depsAvailable ? 2 : 1
const originalSetHookTimeoutMs = pluginRegistry.setHookTimeoutMs.bind(pluginRegistry)

beforeEach(() => {
  resetWorkerBootstrapStateForTests()
  bootstrapRuns = 0
  pluginRegistry.setHookTimeoutMs = (ms: number) => {
    bootstrapRuns++
    originalSetHookTimeoutMs(ms)
  }
})

afterEach(() => {
  // Remove the own-property spy so the prototype method is restored.
  delete (pluginRegistry as unknown as Record<string, unknown>).setHookTimeoutMs
  resetWorkerBootstrapStateForTests()
})

describe('ensureWorkerBootstrapped', () => {
  it('shares one in-flight bootstrap across concurrent first requests (H1)', async () => {
    const env = makeEnv()
    await Promise.all([
      ensureWorkerBootstrapped(env),
      ensureWorkerBootstrapped(env),
      ensureWorkerBootstrapped(env),
    ])
    expect(bootstrapRuns).toBe(1 * callsPerBootstrapRun)
    // Sticky after success: later requests do not re-run initialization.
    await ensureWorkerBootstrapped(env)
    expect(bootstrapRuns).toBe(1 * callsPerBootstrapRun)
  })

  it('clears failed boot state so the next request retries and succeeds (H2)', async () => {
    const env = makeEnv({ BETTER_AUTH_SECRET: undefined })
    const results = await Promise.allSettled([
      ensureWorkerBootstrapped(env),
      ensureWorkerBootstrapped(env),
    ])
    expect(results.every((r) => r.status === 'rejected')).toBe(true)
    expect(bootstrapRuns).toBe(0)

    // Same env object, now fixed — must NOT be poisoned by the earlier failure.
    env.BETTER_AUTH_SECRET = 'test-secret-at-least-32-characters'
    await ensureWorkerBootstrapped(env)
    expect(bootstrapRuns).toBe(1 * callsPerBootstrapRun)
  })

  it('bootstraps distinct env objects independently', async () => {
    await ensureWorkerBootstrapped(makeEnv())
    await ensureWorkerBootstrapped(makeEnv())
    expect(bootstrapRuns).toBe(2 * callsPerBootstrapRun)
  })

  it('resetWorkerBootstrapStateForTests allows re-bootstrap of the same env', async () => {
    const env = makeEnv()
    await ensureWorkerBootstrapped(env)
    resetWorkerBootstrapStateForTests()
    await ensureWorkerBootstrapped(env)
    expect(bootstrapRuns).toBe(2 * callsPerBootstrapRun)
  })
})

describe('bootstrapApp metric sink wiring (H3)', () => {
  it('does not write metrics to the CACHE KV binding during bootstrap', async () => {
    const put = vi.fn(async () => {})
    const env = makeEnv({
      CACHE: { get: vi.fn(async () => null), put } as unknown as KVNamespace,
    })
    const result = await bootstrapApp({ env })
    expect(result.bootstrapped).toBe(true)
    expect(put).not.toHaveBeenCalled()
  })
})

describe('bootstrapApp binding validation (H4)', () => {
  it('fails fast in production when required bindings are missing', async () => {
    await expect(
      bootstrapApp({ env: makeEnv({ ENVIRONMENT: 'production' }) })
    ).rejects.toThrow(/Missing required Cloudflare bindings: DB, CACHE, MEDIA, ASSETS/)
  })

  it('still validates BETTER_AUTH_SECRET in dev', async () => {
    await expect(
      bootstrapApp({ env: makeEnv({ BETTER_AUTH_SECRET: 'short' }) })
    ).rejects.toThrow('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
  })
})