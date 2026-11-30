/**
 * Regression tests: a validation-drop must leave a ledger row.
 *
 * All three pre-send refusal branches (malformed_scope, scope_mismatch,
 * invalid_destination) acked the message after only a logger.warn. Because the
 * producer already markSent the outbox row once sendBatch returned, that ack is
 * the LAST point where the intent exists anywhere — so the dropped event left no
 * `webhook_deliveries` row and no `dead_deliveries` row. An operator debugging
 * "our webhook stopped receiving events" saw an empty delivery list, which is
 * indistinguishable from "no content ever changed".
 *
 * `testDelivery` already records a `failed` row for the identical destination
 * refusal; these branches must not be less durable than the sibling path.
 *
 * Distinct from the round-4 poison-message fix (the outer `catch` retry /
 * dead-letter gate), which these tests also pin as unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createMockEnv } from '../../../test-utils/mock-env'
import type { Env } from '@/env'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import { getMetric, resetMetrics } from '@/observability/metrics'
import type { WebhookQueueMessage } from '@/webhooks/queue-producer'

const { handleQueue } = await import('@/webhooks/queue-consumer')
const { logger } = await import('@/observability/logger')

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

let harness: RealD1Harness
let db: Database
let env: Env

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  env = createMockEnv({ DB: harness.db })
  resetMetrics()
  mockFetch.mockReset()
})

afterEach(() => {
  harness?.close()
})

async function seedWebhook(overrides: Partial<{ id: string; tenantId: string; url: string }> = {}) {
  const timestamp = new Date().toISOString()
  return webhooksRepository.create(db, {
    id: overrides.id ?? 'hook-1',
    tenantId: overrides.tenantId ?? 'tenant-a',
    url: overrides.url ?? 'https://hooks.example.com/endpoint',
    events: ['entry.published'],
    secret: 'test-signing-secret',
    createdAt: timestamp,
    updatedAt: timestamp,
  })
}

function message(body: Partial<WebhookQueueMessage> = {}): WebhookQueueMessage {
  return {
    webhookId: 'hook-1',
    webhookUrl: 'https://hooks.example.com/endpoint',
    tenantId: 'tenant-a',
    maxRetries: 5,
    timeout: 30,
    eventPayload: {
      id: 'evt-drop-1',
      event: 'entry.published',
      timestamp: new Date().toISOString(),
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-a' } },
    },
    ...body,
  }
}

function deliver(body: WebhookQueueMessage, attempts = 1) {
  const msg = { body, attempts, ack: vi.fn(), retry: vi.fn() }
  const batch = { messages: [msg] } as unknown as MessageBatch<WebhookQueueMessage>
  return { msg, batch }
}

describe('queue consumer validation drops leave a terminal ledger row', () => {
  it('scope_mismatch (webhook tenant != event syncChannel) records a failed delivery before acking', async () => {
    await seedWebhook({ tenantId: 'tenant-a' })
    const { msg, batch } = deliver(
      message({
        eventPayload: {
          id: 'evt-scope-1',
          event: 'entry.published',
          timestamp: new Date().toISOString(),
          data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-b' } },
        },
      })
    )

    await handleQueue(batch, env)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
    // The refusal must never reach the network.
    expect(mockFetch).not.toHaveBeenCalled()

    const deliveries = await webhooksRepository.findDeliveries(db, 'hook-1')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.status).toBe('failed')
    expect(deliveries[0]!.eventId).toBe('evt-scope-1')
    expect(deliveries[0]!.eventType).toBe('entry.published')
    // The reason has to be readable, not just "failed".
    expect(String(deliveries[0]!.responseBody)).toMatch(/scope/i)
  })

  it('malformed_scope (no metadata.syncChannel) records a failed delivery before acking', async () => {
    await seedWebhook({ tenantId: 'tenant-a' })
    const { msg, batch } = deliver(
      message({
        eventPayload: {
          id: 'evt-malformed-1',
          event: 'entry.published',
          timestamp: new Date().toISOString(),
          data: { after: { id: 'entry-1' }, metadata: {} },
        },
      })
    )

    await handleQueue(batch, env)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    const deliveries = await webhooksRepository.findDeliveries(db, 'hook-1')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.status).toBe('failed')
    expect(String(deliveries[0]!.responseBody)).toMatch(/malformed/i)
  })

  it('invalid_destination (loopback SSRF refusal) records a failed delivery before acking', async () => {
    await seedWebhook({ tenantId: 'global', url: 'http://127.0.0.1:9099/steal' })
    const { msg, batch } = deliver(message({ tenantId: 'global' }))

    await handleQueue(batch, env)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(mockFetch).not.toHaveBeenCalled()
    const deliveries = await webhooksRepository.findDeliveries(db, 'hook-1')
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.status).toBe('failed')
    expect(String(deliveries[0]!.responseBody)).toMatch(/redirect|loopback|private|refus|not allowed|invalid/i)
  })

  it('a drop for a webhook row that no longer exists still leaves a recoverable dead_deliveries row', async () => {
    // No webhook seeded: webhook_deliveries.webhook_id is an FK, so the ledger
    // row is impossible here — the event must land somewhere else, not vanish.
    const { msg, batch } = deliver(message({ webhookId: 'deleted-hook' }))

    await handleQueue(batch, env)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    const dead = await harness.db
      .prepare('SELECT id, queue, error, payload FROM dead_deliveries')
      .all<{ id: string; queue: string; error: string; payload: string }>()
    expect(dead.results.length).toBe(1)
    expect(String(dead.results[0]!.error)).toMatch(/scope|malformed|unknown/i)
  })

  it('records the drop exactly once across queue redelivery of the same (event, webhook)', async () => {
    await seedWebhook({ tenantId: 'tenant-a' })
    const body = message({
      eventPayload: {
        id: 'evt-dup-drop',
        event: 'entry.published',
        timestamp: new Date().toISOString(),
        data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-b' } },
      },
    })

    const first = deliver(body)
    await handleQueue(first.batch, env)
    const second = deliver(body, 2)
    await handleQueue(second.batch, env)

    expect(first.msg.ack).toHaveBeenCalledTimes(1)
    expect(second.msg.ack).toHaveBeenCalledTimes(1)
    const deliveries = await webhooksRepository.findDeliveries(db, 'hook-1')
    // UNIQUE(event_id, webhook_id) is the dedup guard: one logical delivery.
    expect(deliveries.filter((row) => row.eventId === 'evt-dup-drop')).toHaveLength(1)
  })

  it('a ledger write failure on the drop path is loud and must not become a hot retry loop', async () => {
    await seedWebhook({ tenantId: 'tenant-a' })
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const insert = vi
      .spyOn(webhooksRepository, 'recordRefusedDelivery')
      .mockRejectedValue(new Error('D1 unavailable'))

    const { msg, batch } = deliver(
      message({
        eventPayload: {
          id: 'evt-ledger-fail',
          event: 'entry.published',
          timestamp: new Date().toISOString(),
          data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-b' } },
        },
      })
    )

    await handleQueue(batch, env)

    insert.mockRestore()

    // The message is acked (the drop decision stands) but the lost ledger write
    // is surfaced instead of being a bare swallow.
    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
    const logged = warn.mock.calls.map((call) => String(call[0]))
    expect(logged.some((event) => /ledger_write_failed/.test(event))).toBe(true)
    expect(getMetric('webhook_delivery_ledger_write_failed_total', { reason: 'scope_mismatch' })).toBe(1)
  })
})
