/**
 * Regression tests: subscription fan-out must be bounded and loudly bounded.
 *
 * `findMessagesForEvent` read EVERY enabled webhook for the event's tenant with no
 * `.limit()`, and `webhooksService.create` never counted existing rows, so N was
 * caller-controlled. Since every message is sent through `sendQueueMessages` in
 * batches of <=100, N enabled subscriptions meant N queue messages PER EVENT — on
 * a path reached both from the request's event emit and from `relayOutbox`. One
 * admin mutation with N=50k was a 50k-row D1 read plus ~500 sendBatch requests in
 * a single Worker invocation, and 50k outbound POSTs billed per event.
 *
 * Truncation alone would repeat the Defect-1 class (a subscriber silently losing
 * events), so the ceiling must also be observable.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createMockQueue } from '../../../test-utils/mock-env'
import {
  webhooksRepository,
  WEBHOOK_FANOUT_CEILING,
  WEBHOOK_MAX_PER_TENANT,
} from '@/webhooks/webhooks.repository'
import { buildMessagesForEvent, initWebhookProducer } from '@/webhooks/queue-producer'
import { webhooksService } from '@/webhooks/webhooks.service'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { eventBus, type WebhookEvent } from '@/webhooks/event-bus'

const { logger } = await import('@/observability/logger')

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  resetMetrics()
  eventBus.removeAllListeners()
})

afterEach(() => {
  eventBus.removeAllListeners()
  // vi.spyOn returns the already-installed mock, so without restoring, warn
  // calls from a previous test leak into the next test's assertions.
  vi.restoreAllMocks()
  harness?.close()
})

function event(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: 'evt-fanout-1',
    event: 'entry.published',
    timestamp: new Date().toISOString(),
    data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'tenant-a' } },
    ...overrides,
  }
}

async function seedSubscriptions(count: number, tenantId = 'tenant-a') {
  const timestamp = new Date().toISOString()
  for (let i = 0; i < count; i += 1) {
    await webhooksRepository.create(db, {
      id: `hook-${tenantId}-${i}`,
      tenantId,
      url: `https://hooks.example.com/endpoint-${i}`,
      events: ['entry.published'],
      secret: 'test-signing-secret',
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  }
}

type WarnSpy = { mock: { calls: Array<readonly unknown[]> } }

function truncationCall(warn: WarnSpy) {
  return warn.mock.calls.find((call) =>
    /fanout.*truncat|truncat.*fanout|subscription_ceiling/i.test(String(call[0]))
  )
}

describe('subscription fan-out ceiling', () => {
  it('declares a documented ceiling aligned with the 100-row read convention', () => {
    expect(WEBHOOK_FANOUT_CEILING).toBeGreaterThan(0)
    expect(WEBHOOK_FANOUT_CEILING).toBeLessThanOrEqual(100)
    expect(WEBHOOK_MAX_PER_TENANT).toBeGreaterThan(0)
  })

  it('never builds more messages than the ceiling for one event', async () => {
    await seedSubscriptions(WEBHOOK_FANOUT_CEILING + 40)

    const messages = await buildMessagesForEvent(db, event())

    expect(messages.length).toBeLessThanOrEqual(WEBHOOK_FANOUT_CEILING)
  })

  it('reports the truncation instead of silently dropping subscribers', async () => {
    await seedSubscriptions(WEBHOOK_FANOUT_CEILING + 40)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)

    await buildMessagesForEvent(db, event())

    const call = truncationCall(warn)
    expect(call).toBeDefined()
    // The log must say how many were dropped, or an operator cannot tell a
    // near-miss from a collapse.
    const context = (call?.[1] ?? {}) as Record<string, unknown>
    expect(Number(context.truncated ?? context.dropped ?? context.skipped)).toBeGreaterThanOrEqual(1)
    expect(getMetric('webhook_fanout_truncated_total', {})).toBeGreaterThanOrEqual(1)
  })

  it('emits to every subscriber and stays silent when under the ceiling', async () => {
    await seedSubscriptions(3)
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)

    const messages = await buildMessagesForEvent(db, event())

    expect(messages).toHaveLength(3)
    expect(truncationCall(warn)).toBeUndefined()
    expect(getMetric('webhook_fanout_truncated_total', {})).toBe(0)
  })

  it('bounds the queued messages for a live emit, not just the builder', async () => {
    await seedSubscriptions(WEBHOOK_FANOUT_CEILING + 60)
    const queue = createMockQueue()
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    initWebhookProducer(eventBus, harness.db, queue)

    // emitSync: the default emit dispatches in a queueMicrotask and returns
    // before the listener runs, which would make every assertion below vacuous.
    await eventBus.emitSync('entry.published', {
      after: { id: 'entry-1' },
      metadata: { syncChannel: 'tenant-a' },
    })

    const sendBatch = queue.sendBatch as unknown as ReturnType<typeof vi.fn>
    const sent = sendBatch.mock.calls.flatMap((call: readonly unknown[]) => call[0] as unknown[])
    // Non-vacuous: the ceiling must actually have been reached.
    expect(sent.length).toBe(WEBHOOK_FANOUT_CEILING)
    expect(sent.length).toBeLessThanOrEqual(WEBHOOK_FANOUT_CEILING)
    // 160 messages would otherwise be 2 sendBatch requests of <=100.
    expect(sendBatch.mock.calls.length).toBeLessThanOrEqual(1)
    expect(truncationCall(warn)).toBeDefined()
  })

  it('does not let a cross-tenant subscription consume the ceiling', async () => {
    await seedSubscriptions(WEBHOOK_FANOUT_CEILING + 40, 'tenant-b')
    await seedSubscriptions(2, 'tenant-a')

    const messages = await buildMessagesForEvent(db, event())

    // tenant-b rows must never occupy the tenant-a window.
    expect(messages.every((m) => m.tenantId === 'tenant-a')).toBe(true)
    expect(messages).toHaveLength(2)
  })
})

describe('per-tenant webhook registration cap', () => {
  it('rejects a registration past the per-tenant ceiling', async () => {
    await seedSubscriptions(WEBHOOK_MAX_PER_TENANT)

    const result = await webhooksService.create(
      db,
      { url: 'https://hooks.example.com/one-too-many', events: ['entry.published'] },
      'tenant-a'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('LIMIT_EXCEEDED')
      expect(result.error.message).toMatch(/limit|maximum|per.tenant/i)
    }
    // A real COUNT, so an over-cap insert can never have landed.
    expect(await webhooksRepository.countByTenant(db, 'tenant-a')).toBe(WEBHOOK_MAX_PER_TENANT)
  })

  it('counts only the owning tenant, so one tenant cannot exhaust another', async () => {
    await seedSubscriptions(WEBHOOK_MAX_PER_TENANT, 'tenant-a')

    const other = await webhooksService.create(
      db,
      { url: 'https://hooks.example.com/fine', events: ['entry.published'] },
      'tenant-b'
    )

    expect(other.success).toBe(true)
  })
})
