/**
 * Regression tests: global declared-size ceiling for mutating API requests.
 *
 * The api-security guard refuses absurd declared Content-Lengths in
 * `onRequest`, before Elysia parses (buffers) the body. Previously only the
 * upload/import route gates looked at declared sizes — and only when one was
 * declared — so generic mutating routes accepted unbounded declared bodies.
 * The ceiling must stay at or above the asset upload wire budget (encoded
 * 25 MiB hard ceiling) or legitimate uploads would be refused here first.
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
  `../../auth/api-security.plugin?bypass=${Date.now()}`
)
const { MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING } = await import(
  `../../assets/file-policy?bypass=${Date.now() + 1}`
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
  it('stays at or above the asset upload wire budget', () => {
    const uploadWireBudget =
      Math.ceil(MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING / 3) * 4 + 8 * 1024
    expect(MAX_DECLARED_REQUEST_BYTES).toBeGreaterThanOrEqual(uploadWireBudget)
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
})
