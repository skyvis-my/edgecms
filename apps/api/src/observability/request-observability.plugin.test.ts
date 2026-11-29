import { describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { createMetricsRegistry } = await import('./metrics')
const { createRequestObservabilityPlugin } = await import('./request-observability.plugin')

function buildTestApp(registry = createMetricsRegistry()) {
  const app = new Elysia()
    .use(createRequestObservabilityPlugin({ metricsRegistry: registry }))
    .get('/probe', () => ({ ok: true }))
    .get('/boom', () => {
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
    const res = await app.handle(new Request('http://localhost/boom'))
    expect(res.status).toBe(500)
    const series = registry
      .histogramSnapshot()
      .get('http_request_duration_seconds|method=GET,path=/boom,status=500')
    expect(series?.count).toBe(1)
  })

  it('response x-request-id matches the requestId in structured logs (success path)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { app } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/probe'))
    const headerId = res.headers.get('x-request-id')
    expect(headerId).toBeTruthy()

    const logged = spy.mock.calls
      .map((call) => JSON.parse(call[0] as string) as Record<string, unknown>)
      .find((entry) => entry.message === 'request_completed')
    spy.mockRestore()
    expect(logged?.requestId).toBe(headerId)
  })

  it('response x-request-id matches the requestId in structured logs (error path)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app } = buildTestApp()
    const res = await app.handle(new Request('http://localhost/boom'))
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
})