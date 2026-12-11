/**
 * Regression tests (W1, write time): a webhook row must not be able to carry a
 * reserved signing header name.
 *
 * `signingHeaders` are merged into the outbound request, so a stored
 * `x-edgecms-signature` / `x-webhook-signature` header turns the HMAC into an
 * attacker-chosen static value. The service is the only production write path
 * (webhooks.controller.ts:82/:186 -> webhooksService.create/update ->
 * webhooks.repository), so the denial belongs here.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { webhooksRepository } from '../../webhooks/webhooks.repository'

const outboxModule = await import(`../../webhooks/webhooks.service?bypass=${Date.now()}`)
const { webhooksService } = outboxModule

vi.mock('../../webhooks/webhooks.repository', () => ({
  webhooksRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
    findDeliveries: vi.fn(),
    createDelivery: vi.fn(),
    // Registration-cap read; "no webhooks yet" keeps create() reaching the
    // header assertion this file is about.
    countByTenant: vi.fn().mockResolvedValue(0),
  },
}))

const mockRepo = webhooksRepository as unknown as {
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
}

const EXISTING = {
  id: 'webhook-1',
  tenantId: 'global',
  url: 'https://example.com/hook',
  events: ['entry.created'],
  secret: 'secret',
  headers: null,
  enabled: true,
}

describe('reserved signing headers are denied at webhook write time (W1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRepo.create.mockImplementation(async (_db: unknown, row: Record<string, unknown>) => row)
    mockRepo.update.mockImplementation(async (_db: unknown, _id: string, patch: Record<string, unknown>) => ({
      ...EXISTING,
      ...patch,
    }))
    mockRepo.findById.mockResolvedValue({ ...EXISTING })
  })

  it('create() rejects a lowercase x-edgecms-signature header', async () => {
    const result = await webhooksService.create(
      {} as Database,
      {
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { 'x-edgecms-signature': 'sha256=' + '0'.repeat(64) },
      },
      'global'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('x-edgecms-signature')
    }
    expect(mockRepo.create).not.toHaveBeenCalled()
  })

  it('create() rejects a mixed-case x-WebHook-Signature header (case-insensitive deny)', async () => {
    const result = await webhooksService.create(
      {} as Database,
      {
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { 'X-WebHook-Signature': 'sha256=' + 'f'.repeat(64) },
      },
      'global'
    )

    expect(result.success).toBe(false)
    expect(mockRepo.create).not.toHaveBeenCalled()
  })

  it('update() rejects a reserved header name on an existing webhook', async () => {
    const result = await webhooksService.update(
      {} as Database,
      'webhook-1',
      { headers: { 'x-edgecms-signature': 'sha256=deadbeef' } },
      'global'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
    }
    expect(mockRepo.update).not.toHaveBeenCalled()
  })

  it('create() still accepts ordinary custom headers', async () => {
    const result = await webhooksService.create(
      {} as Database,
      {
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { Authorization: 'Bearer token', 'X-Tenant': 'acme' },
      },
      'global'
    )

    expect(result.success).toBe(true)
    expect(mockRepo.create).toHaveBeenCalledTimes(1)
  })
})

describe('reserved-header helpers (W1)', () => {
  it('exposes a case-insensitive detector and stripper for the send path', async () => {
    const svc = outboxModule as unknown as {
      findReservedWebhookHeaderNames?: (h: Record<string, string> | null | undefined) => string[]
      stripReservedWebhookHeaders?: (h: Record<string, string> | null | undefined) => Record<string, string>
    }
    expect(typeof svc.findReservedWebhookHeaderNames).toBe('function')
    expect(typeof svc.stripReservedWebhookHeaders).toBe('function')

    expect(
      svc.findReservedWebhookHeaderNames!({
        'X-EdgeCMS-Signature': 'a',
        'x-webhook-signature': 'b',
        'X-Real': 'c',
      })
    ).toEqual(['X-EdgeCMS-Signature', 'x-webhook-signature'])

    expect(
      svc.stripReservedWebhookHeaders!({
        'x-edgecms-signature': 'forged',
        'X-WebHook-Signature': 'forged',
        Authorization: 'Bearer keep-me',
      })
    ).toEqual({ Authorization: 'Bearer keep-me' })
  })
})

describe('expanded owned-header denylist (ticket 4a)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRepo.create.mockImplementation(async (_db: unknown, row: Record<string, unknown>) => row)
    mockRepo.update.mockImplementation(async (_db: unknown, _id: string, patch: Record<string, unknown>) => ({
      ...EXISTING,
      ...patch,
    }))
    mockRepo.findById.mockResolvedValue({ ...EXISTING })
  })

  it('create() rejects owned content/trace headers case-insensitively', async () => {
    for (const name of [
      'Content-Type',
      'content-length',
      'Host',
      'User-Agent',
      'x-request-id',
      'traceparent',
      'X-Webhook-Delivery-Id',
    ]) {
      const result = await webhooksService.create(
        {} as Database,
        {
          url: 'https://example.com/hook',
          events: ['entry.created'],
          headers: { [name]: 'x' },
        },
        'global'
      )
      expect(result.success).toBe(false)
    }
    expect(mockRepo.create).not.toHaveBeenCalled()
  })

  it('create() rejects invalid header names and CRLF-bearing values', async () => {
    const badName = await webhooksService.create(
      {} as Database,
      {
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { 'Bad Name': 'x' },
      },
      'global'
    )
    expect(badName.success).toBe(false)

    const crlf = await webhooksService.create(
      {} as Database,
      {
        url: 'https://example.com/hook',
        events: ['entry.created'],
        headers: { 'X-Test': 'a\r\nInjected: 1' },
      },
      'global'
    )
    expect(crlf.success).toBe(false)
    if (!crlf.success) expect(crlf.error.code).toBe('VALIDATION_ERROR')
    expect(mockRepo.create).not.toHaveBeenCalled()
  })

  it('stripReservedWebhookHeaders drops owned and invalid entries, keeps ordinary ones', async () => {
    const svc = outboxModule as unknown as {
      stripReservedWebhookHeaders?: (h: Record<string, string> | null | undefined) => Record<string, string>
    }
    expect(typeof svc.stripReservedWebhookHeaders).toBe('function')
    expect(
      svc.stripReservedWebhookHeaders!({
        'Content-Type': 'text/plain',
        'Bad Name': 'x',
        'X-Ok': '1',
        'X-Crlf': 'a\nb',
        Authorization: 'Bearer [REDACTED]',
      })
    ).toEqual({ 'X-Ok': '1', Authorization: 'Bearer [REDACTED]' })
  })
})
