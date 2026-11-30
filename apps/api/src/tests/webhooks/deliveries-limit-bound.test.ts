/**
 * Regression tests: the deliveries endpoint's declared page bound must be the
 * bound actually applied.
 *
 * The controller declared `limit: maximum: 200` while webhooks.repository clamped
 * to 100, so a client asking for 200 rows silently received 100 with nothing in the
 * response telling them so. The declared maximum now shares one exported constant
 * with the applied clamp, so an over-request is a visible validation error instead
 * of a quiet truncation, and the two numbers cannot drift apart again.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { WEBHOOK_MAX_DELIVERIES_PAGE } from '@/webhooks/webhooks.repository'

const mockDb = {} as D1Database
const mockWebhooksService = { getDeliveries: vi.fn() }

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: {} as R2Bucket },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'u1' } }
      },
    },
  }),
}))

vi.mock('../../webhooks/webhooks.service', () => ({ webhooksService: mockWebhooksService }))

const { webhooksController } = await import(
  `../../webhooks/webhooks.controller?bypass=${Date.now()}`
)

async function fetchDeliveries(limit: number) {
  const app = new Elysia().use(webhooksController)
  return app.handle(
    new Request(`http://localhost/api/admin/webhooks/hook-1/deliveries?limit=${limit}`)
  )
}

describe('GET /:webhookId/deliveries page bound', () => {
  beforeEach(() => {
    mockWebhooksService.getDeliveries.mockReset()
    // A handler that runs answers 200, so a non-2xx can only come from the
    // declared bound rejecting the request.
    mockWebhooksService.getDeliveries.mockResolvedValue({
      success: true,
      data: { deliveries: [], total: 120 },
    })
  })

  it('declares a maximum that matches the clamp the repository applies', () => {
    expect(WEBHOOK_MAX_DELIVERIES_PAGE).toBe(100)
  })

  it('serves a request at the declared maximum', async () => {
    const before = mockWebhooksService.getDeliveries.mock.calls.length

    const response = await fetchDeliveries(WEBHOOK_MAX_DELIVERIES_PAGE)

    expect(response.status).toBe(200)
    expect(mockWebhooksService.getDeliveries.mock.calls.length).toBe(before + 1)
    const calls = mockWebhooksService.getDeliveries.mock.calls as unknown as Array<
      readonly unknown[]
    >
    const options = calls[calls.length - 1]![3] as { limit: number }
    expect(options.limit).toBe(WEBHOOK_MAX_DELIVERIES_PAGE)
  })

  it('rejects a limit above the applied clamp instead of silently truncating it', async () => {
    const before = mockWebhooksService.getDeliveries.mock.calls.length

    const response = await fetchDeliveries(WEBHOOK_MAX_DELIVERIES_PAGE + 1)

    expect(response.status).toBeGreaterThanOrEqual(400)
    // The old behaviour: the handler ran with limit=101 and quietly returned 100.
    expect(mockWebhooksService.getDeliveries.mock.calls.length).toBe(before)
  })

  it('rejects the previously-declared 200 ceiling', async () => {
    const before = mockWebhooksService.getDeliveries.mock.calls.length

    const response = await fetchDeliveries(200)

    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(mockWebhooksService.getDeliveries.mock.calls.length).toBe(before)
  })
})
