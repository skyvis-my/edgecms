/**
 * Regression tests: global declared-size ceiling for mutating API requests.
 *
 * The api-security guard refuses absurd declared Content-Lengths in
 * `onRequest`, before Elysia parses (buffers) the body.
 */

import { describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockKv = {
  get: vi.fn(async () => null),
  put: vi.fn(async () => {}),
  delete: vi.fn(async () => {}),
} as unknown as KVNamespace

mock.module('cloudflare:workers', () => ({
  env: { CACHE: mockKv },
}))

const { createApiSecurityGuardPlugin, MAX_DECLARED_REQUEST_BYTES } = await import(
  `../../auth/api-security.plugin`
)

const handler = vi.fn(() => ({ ok: true }))

function makeApp() {
  return new Elysia()
    .use(
      createApiSecurityGuardPlugin({
        resolveAllowedCorsOrigin: async () => null,
      })
    )
    .post('/api/public/echo', handler)
    .delete('/api/public/echo', handler)
}

function streamedBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"streamed":true}'))
      controller.close()
    },
  })
}

describe('global declared-size ceiling', () => {
  it('exports a positive ceiling', () => {
    expect(MAX_DECLARED_REQUEST_BYTES).toBeGreaterThan(0)
  })

  it('refuses an absurd declared Content-Length before the handler runs', async () => {
    handler.mockClear()
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(64 * 1024 * 1024),
        },
        body: '{"never":"parsed"',
      })
    )

    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('refuses a streamed body with no declared length (W5-01/W5-09 P1)', async () => {
    handler.mockClear()
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: streamedBody(),
      } as RequestInit)
    )

    expect(response.status).toBe(411)
    expect(handler).not.toHaveBeenCalled()
    const body = (await response.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('LENGTH_REQUIRED')
  })

  it('refuses an absurd declared Content-Length on DELETE too (W5-01 P1)', async () => {
    handler.mockClear()
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(64 * 1024 * 1024),
        },
        body: '{"never":"parsed"',
      })
    )

    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('refuses a streamed DELETE body with no declared length (W5-01 P1)', async () => {
    handler.mockClear()
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: streamedBody(),
      } as RequestInit)
    )

    expect(response.status).toBe(411)
    expect(handler).not.toHaveBeenCalled()
  })

  it('does not refuse a request declared under the ceiling', async () => {
    handler.mockClear()
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '1024',
        },
        body: '{"a":1}',
      })
    )

    expect(response.status).not.toBe(413)
  })

  // R23 P1-01: a LYING small Content-Length must not bypass the ceiling —
  // actual parsed size is gated before the handler runs.
  it('refuses a lying small Content-Length with an over-ceiling actual body', async () => {
    handler.mockClear()
    const filler = 'a'.repeat(MAX_DECLARED_REQUEST_BYTES + 1024)
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode(`{"data":"${filler.slice(0, 1024 * 1024)}`))
        controller.enqueue(enc.encode(filler.slice(1024 * 1024)))
        controller.enqueue(enc.encode('"}'))
        controller.close()
      },
    })
    const response = await makeApp().handle(
      new Request('http://localhost/api/public/echo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '2',
        },
        body: oversized,
        duplex: 'half',
      } as RequestInit)
    )

    expect(response.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })
})
