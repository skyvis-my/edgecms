import { describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { createMetricsRegistry } = await import('./metrics')
const { createRequestObservabilityPlugin, normalizePathLabel } = await import(
  './request-observability.plugin'
)

function buildTestApp(registry = createMetricsRegistry()) {
  const app = new Elysia()
    .use(createRequestObservabilityPlugin({ metricsRegistry: registry }))
    .get('/probe', () => ({ ok: true }))
    .get('/upload', () => {
      throw new Error('kaboom')
    })
  return { app, registry }
}

describe('request observability plugin', () => {
  it('records http_requests_total and an http_request_duration histogram', async () => {
    const { app, registry } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/probe'))
    expect(res.status).toBe(200)

    expect(
      registry.get('http_requests_total', { method: 'GET', path: '/probe', status: '200' })
    ).toBe(1)

    const series = registry
      .histogramSnapshot()
      .get('http_request_duration_seconds|method=GET,path=/probe,status=200')
    expect(series).toBeDefined()
    expect(series?.count).toBe(1)
    expect(series?.sum).toBeGreaterThanOrEqual(0)
  })

  it('records duration histogram on the error path too', async () => {
    const { app, registry } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/upload'))
    expect(res.status).toBe(500)
    const series = registry
      .histogramSnapshot()
      .get('http_request_duration_seconds|method=GET,path=/upload,status=500')
    expect(series?.count).toBe(1)
  })

  it('response x-request-id matches the requestId in structured logs (success path)', async () => {
    // Success logs are debug-gated (log-volume cost): enable DEBUG for this test.
    const prevDebug = process.env.DEBUG
    process.env.DEBUG = '1'
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const { app } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/probe'))
    const headerId = res.headers.get('x-request-id')
    expect(headerId).toBeTruthy()

    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_completed')
    spy.mockRestore()
    if (prevDebug === undefined) delete process.env.DEBUG
    else process.env.DEBUG = prevDebug
    expect(logged?.requestId).toBe(headerId)
  })

  it('emits no per-request success log at info level by default', async () => {
    const prevDebug = process.env.DEBUG
    delete process.env.DEBUG
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { app } = buildTestApp()
    await app.handle(new Request('http://localhost/probe'))
    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_completed')
    spy.mockRestore()
    if (prevDebug !== undefined) process.env.DEBUG = prevDebug
    expect(logged).toBeUndefined()
  })

  it('response x-request-id matches the requestId in structured logs (error path)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/upload'))
    const headerId = res.headers.get('x-request-id')
    expect(headerId).toBeTruthy()

    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_failed')
    spy.mockRestore()
    expect(logged?.requestId).toBe(headerId)
  })

  it('honors an inbound traceparent trace ID end to end', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const { app } = buildTestApp()
    const res = await app.handle(
      new Request('http://localhost/probe', {
        headers: { traceparent: `00-${traceId}-00f067e047910b95-01` },
      })
    )
    expect(res.headers.get('x-request-id')).toBe(traceId)
  })

  it('evaluates a lazy HSTS getter per request on HTTPS', async () => {
    let hstsValue = 'max-age=100'
    const app = new Elysia()
      .use(
        createRequestObservabilityPlugin({
          metricsRegistry: createMetricsRegistry(),
          hstsHeader: () => hstsValue,
        })
      )
      .get('/probe', () => ({ ok: true }))

    const first = await app.handle(new Request('https://localhost/probe'))
    expect(first.headers.get('strict-transport-security')).toBe('max-age=100')

    hstsValue = 'max-age=200'
    const second = await app.handle(new Request('https://localhost/probe'))
    expect(second.headers.get('strict-transport-security')).toBe('max-age=200')
  })

  it('includes durationMs in request_completed logs', async () => {
    const prevDebug = process.env.DEBUG
    process.env.DEBUG = '1'
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const { app } = buildTestApp()
    await app.handle(new Request('http://localhost/probe'))
    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_completed')
    spy.mockRestore()
    if (prevDebug === undefined) delete process.env.DEBUG
    else process.env.DEBUG = prevDebug
    expect(typeof logged?.durationMs).toBe('number')
    expect(logged?.durationMs as number).toBeGreaterThanOrEqual(0)
  })

  it('includes durationMs in request_failed logs', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = buildTestApp()
    await app.handle(new Request('http://localhost/upload'))
    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_failed')
    spy.mockRestore()
    expect(typeof logged?.durationMs).toBe('number')
  })

  it('bounds metric series under a 1000-slug anonymous flood (route-template labels)', async () => {
    const registry = createMetricsRegistry()
    const app = new Elysia()
      .use(createRequestObservabilityPlugin({ metricsRegistry: registry }))
      .get('/api/public/:collectionSlug/:entryIdOrSlug', () => ({ ok: true }))

    for (let i = 0; i < 1000; i++) {
      const res = await app.handle(
        new Request(`http://localhost/api/public/collection-${i}/entry-slug-${i}`)
      )
      expect(res.status).toBe(200)
    }

    const counterKeys = [...registry.snapshot().keys()].filter((key) =>
      key.startsWith('http_requests_total|')
    )
    expect(counterKeys).toEqual([
      'http_requests_total|method=GET,path=/api/public/:collectionSlug/:entryIdOrSlug,status=200',
    ])
    expect(registry.histogramSnapshot().size).toBe(1)
    expect(
      registry.get('http_requests_total', {
        method: 'GET',
        path: '/api/public/:collectionSlug/:entryIdOrSlug',
        status: '200',
      })
    ).toBe(1000)
  })

  it('collapses unknown segments so a 404 slug flood cannot poison labels', async () => {
    const registry = createMetricsRegistry()
    const app = new Elysia()
      .use(createRequestObservabilityPlugin({ metricsRegistry: registry }))
      .get('/probe', () => ({ ok: true }))

    for (let i = 0; i < 300; i++) {
      await app.handle(
        new Request(`http://localhost/api/public/random-slug-${i}/entry-${i}`)
      )
    }

    const counterKeys = [...registry.snapshot().keys()].filter((key) =>
      key.startsWith('http_requests_total|')
    )
    expect(counterKeys).toEqual([
      'http_requests_total|method=GET,path=/api/public/:param/:param,status=404',
    ])
  })
})

describe('Server-Timing header', () => {
  it('emits total;dur on success and error responses', async () => {
    const { app } = buildTestApp()
    const ok = await app.handle(new Request('http://localhost/probe'))
    expect(ok.headers.get('server-timing')).toMatch(/^total;dur=\d+$/)
    const err = await app.handle(new Request('http://localhost/upload'))
    expect(err.status).toBe(500)
    expect(err.headers.get('server-timing')).toMatch(/^total;dur=\d+$/)
  })

  it('merges total;dur into a handler-set cache breakdown instead of replacing it', async () => {
    const registry = createMetricsRegistry()
    const app = new Elysia()
      .use(createRequestObservabilityPlugin({ metricsRegistry: registry }))
      .get('/cached', ({ set }) => {
        set.headers['Server-Timing'] = 'cache;desc="kv";dur=3'
        return { ok: true }
      })
    const res = await app.handle(new Request('http://localhost/cached'))
    expect(res.headers.get('server-timing')).toMatch(/^cache;desc="kv";dur=3, total;dur=\d+$/)
  })
})

describe('normalizePathLabel cardinality bounds', () => {
  it('keeps known static segments and collapses unknown ones', () => {
    expect(normalizePathLabel('/api/health')).toBe('/api/health')
    expect(normalizePathLabel('/api/public/my-collection/my-entry')).toBe(
      '/api/public/:param/:param'
    )
    expect(
      normalizePathLabel('/api/admin/entries/123e4567-e89b-12d3-a456-426614174000')
    ).toBe('/api/admin/entries/:id')
    expect(normalizePathLabel('/api/admin/entries/42')).toBe('/api/admin/entries/:id')
  })

  it('caps label length and depth', () => {
    const longSegment = 'a'.repeat(500)
    const label = normalizePathLabel(`/api/${longSegment}`)
    expect(label.length).toBeLessThanOrEqual(160)

    const deep = `/api/${Array.from({ length: 40 }, () => 'health').join('/')}`
    const deepLabel = normalizePathLabel(deep)
    expect(deepLabel.split('/').length).toBeLessThanOrEqual(14)
    expect(deepLabel.endsWith('/:rest')).toBe(true)
  })
})