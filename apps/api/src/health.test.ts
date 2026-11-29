import { describe, expect, it, mock, vi } from 'bun:test'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { buildHealthStatus, probeBinding } = await import('./health')

function mockDb(ok = true) {
  return {
    prepare: vi.fn(() => ({
      first: ok ? vi.fn(async () => ({ ok: 1 })) : vi.fn(async () => {
        throw new Error('raw D1 internals: no such table secret_table')
      }),
    })),
  } as unknown as D1Database
}

function mockKv() {
  return { get: vi.fn(async () => null) } as unknown as KVNamespace
}

function mockR2() {
  return { head: vi.fn(async () => null) } as unknown as R2Bucket
}

function allBindings() {
  return {
    db: mockDb(),
    kv: mockKv(),
    r2: mockR2(),
    assets: mockR2(),
    scheduler: { idFromName: vi.fn(() => 'id') } as unknown as DurableObjectNamespace,
    webhooks: {} as Queue,
  }
}

describe('health probe sanitization', () => {
  it('never exposes raw binding error messages', async () => {
    const health = await buildHealthStatus({
      ...allBindings(),
      db: mockDb(false),
    })
    expect(health.status).toBe('unhealthy')
    expect(health.subsystems.database.status).toBe('error')
    expect(health.subsystems.database.error).toBe('probe_failed')
    expect(JSON.stringify(health)).not.toContain('secret_table')
  })

  it('performs a real R2 head roundtrip for media', async () => {
    const r2 = mockR2()
    const health = await buildHealthStatus({ ...allBindings(), r2 })
    expect(health.subsystems.media.status).toBe('ok')
    expect(r2.head).toHaveBeenCalledWith('__health_probe__')
  })

  it('exercises scheduler idFromName when available', async () => {
    const idFromName = vi.fn(() => 'id')
    const health = await buildHealthStatus({
      ...allBindings(),
      scheduler: { idFromName } as unknown as DurableObjectNamespace,
    })
    expect(health.subsystems.scheduler.status).toBe('ok')
    expect(idFromName).toHaveBeenCalledWith('__health_probe__')
  })
})

describe('probe timeouts', () => {
  it('marks a hung probe as error with probe_timeout', async () => {
    const hung = { get: () => new Promise<null>(() => {}) } as unknown as KVNamespace
    const result = await probeBinding(hung, async (k) => {
      await k.get('__health_probe__')
    }, 10)
    expect(result.status).toBe('error')
    expect(result.error).toBe('probe_timeout')
  })

  it('returns ok with latency for a fast probe', async () => {
    const result = await probeBinding(mockKv(), async (k) => {
      await k.get('__health_probe__')
    }, 1000)
    expect(result.status).toBe('ok')
    expect(typeof result.latencyMs).toBe('number')
  })

  it('reports missing bindings without probing', async () => {
    const result = await probeBinding(undefined, async () => {}, 10)
    expect(result.status).toBe('missing')
  })
})