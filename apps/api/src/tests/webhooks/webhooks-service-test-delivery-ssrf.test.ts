/**
 * Regression tests: `webhooksService.testDelivery` must not behave as an
 * unvalidated outbound proxy.
 *
 * The admin "test webhook" button is reachable by editor-role principals and
 * the response body is persisted and echoed back to the caller, so an
 * unvalidated fetch turns into an arbitrary-scheme/arbitrary-port proxy with
 * reflected responses. Two invariants are pinned here:
 * 1. The same destination policy the queue send path applies runs BEFORE any
 *    fetch — a refused destination is never contacted and is recorded as a
 *    failed delivery row.
 * 2. Redirects are refused (redirect: 'manual' + 3xx treated as failure), so a
 *    hostile endpoint cannot hop the request to a private address.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { webhooksRepository } from '../../webhooks/webhooks.repository'
import { resolveWebhookDestinationPolicy } from '../../webhooks/webhook-destination-policy'
import { signSerializedPayload } from '../../webhooks/webhook-delivery.service'

const { webhooksService } = await import(`../../webhooks/webhooks.service?bypass=${Date.now()}`)

vi.mock('../../webhooks/webhooks.repository', () => ({
  webhooksRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
    findDeliveries: vi.fn(),
    createDelivery: vi.fn(),
  },
}))

const mockRepo = webhooksRepository as unknown as {
  findById: ReturnType<typeof vi.fn>
  createDelivery: ReturnType<typeof vi.fn>
}

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

function webhookWithUrl(url: string) {
  return {
    id: 'wh-1',
    tenantId: 'global',
    url,
    events: ['entry.created'],
    secret: 'secret123',
    headers: null,
    enabled: true,
    retryMaxRetries: 5,
    retryBackoff: 'exponential' as const,
    retryTimeout: 30,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function firstRecordedDelivery() {
  return mockRepo.createDelivery.mock.calls[0]?.[1] as Record<string, unknown>
}

describe('testDelivery destination validation (SSRF)', () => {
  const mockDb = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockRepo.createDelivery.mockResolvedValue({ id: 'delivery-1' })
  })

  const refusedUrls = [
    'https://127.0.0.1/hook',
    'https://localhost/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/hook',
    'https://192.168.1.10/hook',
    'https://[::1]/hook',
    'https://0177.0.0.1/hook',
    'http://public.example.com/hook',
    'https://public.example.com:8443/hook',
    'https://user:pass@public.example.com/hook',
    'https://metadata.google.internal/hook',
  ]

  for (const url of refusedUrls) {
    it(`never fetches ${url}, even with no policy threaded by the caller`, async () => {
      mockRepo.findById.mockResolvedValue(webhookWithUrl(url))

      const result = await webhooksService.testDelivery(mockDb, 'wh-1')

      expect(mockFetch).not.toHaveBeenCalled()
      expect(result.success).toBe(false)
      expect(firstRecordedDelivery()).toMatchObject({ webhookId: 'wh-1', status: 'failed' })
    })
  }

  it('records the refusal reason instead of reporting success', async () => {
    mockRepo.findById.mockResolvedValue(webhookWithUrl('https://169.254.169.254/latest/meta-data'))

    const result = await webhooksService.testDelivery(mockDb, 'wh-1')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.message).toMatch(/private|local|loopback/i)
    }
    const row = firstRecordedDelivery()
    expect(row.status).toBe('failed')
    expect(String(row.responseBody)).toMatch(/private|local|loopback/i)
  })

  it('enforces the configured host allowlist before fetching', async () => {
    mockRepo.findById.mockResolvedValue(webhookWithUrl('https://evil.example.org/hook'))
    const policy = resolveWebhookDestinationPolicy({
      ENVIRONMENT: 'production',
      WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com',
    })

    const result = await webhooksService.testDelivery(mockDb, 'wh-1', undefined, policy)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(result.success).toBe(false)
    expect(firstRecordedDelivery()).toMatchObject({ status: 'failed' })
  })

  it('still delivers to an allowlisted public host', async () => {
    mockRepo.findById.mockResolvedValue(webhookWithUrl('https://hooks.example.com/hook'))
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))
    const policy = resolveWebhookDestinationPolicy({
      ENVIRONMENT: 'production',
      WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com',
    })

    const result = await webhooksService.testDelivery(mockDb, 'wh-1', undefined, policy)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
    expect(firstRecordedDelivery()).toMatchObject({ status: 'delivered', responseStatus: 200 })
  })
})

describe('testDelivery redirect refusal', () => {
  const mockDb = {} as Database
  const REDIRECT_TARGET = 'https://169.254.169.254/latest/meta-data'

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockRepo.createDelivery.mockResolvedValue({ id: 'delivery-1' })
    mockRepo.findById.mockResolvedValue(webhookWithUrl('https://hooks.example.com/hook'))
  })

  for (const status of [301, 302, 307, 308]) {
    it(`reports HTTP ${status} as a failed delivery without fetching the target`, async () => {
      mockFetch.mockResolvedValue(new Response(null, { status, headers: { Location: REDIRECT_TARGET } }))

      const result = await webhooksService.testDelivery(mockDb, 'wh-1')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockFetch).toHaveBeenCalledWith(
        'https://hooks.example.com/hook',
        expect.objectContaining({ redirect: 'manual' })
      )
      expect(mockFetch.mock.calls.every((call) => call[0] !== REDIRECT_TARGET)).toBe(true)
      expect(result.success).toBe(false)

      const row = firstRecordedDelivery()
      expect(row.status).toBe('failed')
      expect(row.responseStatus).toBe(status)
      expect(String(row.responseBody)).toContain('redirect')
    })
  }
})

describe('testDelivery signing (ticket 4a)', () => {
  const mockDb = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    mockRepo.createDelivery.mockResolvedValue({ id: 'delivery-1' })
    mockRepo.findById.mockResolvedValue({
      ...webhookWithUrl('https://hooks.example.com/hook'),
      secret: 'secret123',
      headers: {
        'x-edgecms-signature': 'forged-static-signature',
        'Content-Type': 'text/plain',
        'X-Custom': 'keep',
      },
    })
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))
  })

  it('sends a computed HMAC over the exact body, owned content-type, and stripped forged signature', async () => {
    const result = await webhooksService.testDelivery(mockDb, 'wh-1')

    expect(result.success).toBe(true)
    const init = mockFetch.mock.calls[0]?.[1] as { headers: Record<string, string>; body: string }
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.headers['X-Custom']).toBe('keep')
    const expected = await signSerializedPayload('secret123', init.body)
    expect(init.headers['x-edgecms-signature']).toBe(expected['x-edgecms-signature'])
    expect(init.headers['x-edgecms-signature']).not.toBe('forged-static-signature')
  })
})
