/**
 * Regression tests: platform retry budget vs. dead-letter visibility (R6-E).
 *
 * Cloudflare Queues semantics (verified against
 * https://developers.cloudflare.com/queues/):
 * - `Message.attempts` "starts at 1" on the initial delivery.
 * - `max_retries` (5 in apps/api/wrangler.toml) counts RETRIES after that
 *   initial delivery, so the last delivery the consumer ever sees has
 *   attempts = 6 = PLATFORM_QUEUE_MAX_RETRIES + 1.
 * - Calling msg.retry() on that last delivery does NOT re-queue: the platform
 *   routes the message to the configured dead_letter_queue, and no consumer is
 *   attached to the DLQs (edgecms-webhook-dlq*), so nothing in this repo or the
 *   admin ever reads those messages.
 *
 * dead_deliveries is the only operator-visible sink (GET /dead-letter +
 * redrive). Every branch that would retry must therefore decide, on the final
 * platform delivery, whether this is the last delivery — and if so persist the
 * dead delivery BEFORE letting the message go.
 *
 * These tests drive handleQueue directly with a live in_flight claim row so the
 * in-flight defer branch is taken, and with a failing dead-letter DB to pin the
 * "no ack / no fake retry / honest loss log" contract.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { webhooks } from '@/database/schema/webhooks.schema'
import type { WebhookQueueMessage } from './queue-producer'

const consumer = await import(`./queue-consumer?bypass=${Date.now()}`)
const handleQueue = consumer.handleQueue as (
  batch: MessageBatch<WebhookQueueMessage>,
  env: Env
) => Promise<void>
// Pre-change the constant is not exported; the documented final delivery with
// max_retries = 5 is attempts 6, so the fallback keeps these tests exercising
// real behavior instead of dying at import.
const LAST_FINAL_ATTEMPTS: number = consumer.LAST_PLATFORM_DELIVERY_ATTEMPTS ?? 6

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

type PrepareCall = { sql: string; args: unknown[] }

function createDeadLetterDb(opts?: { failRun?: boolean }) {
  const prepareCalls: PrepareCall[] = []
  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...args: unknown[]) => {
        prepareCalls.push({ sql, args })
        return {
          run: vi.fn().mockImplementation(() =>
            opts?.failRun
              ? Promise.reject(new Error('D1 unavailable'))
              : Promise.resolve({ success: true })
          ),
        }
      },
    })),
  }
  return { db: db as unknown as D1Database, prepareCalls }
}

const WEBHOOK_ROW = {
  id: 'webhook-1',
  tenantId: 'global',
  url: 'https://example.com/webhook',
  secret: 'db-secret',
  headers: null,
  enabled: true,
  retryMaxRetries: 5,
  retryTimeout: 30,
}

/**
 * Fake drizzle orm whose webhook_deliveries table always holds ONE live
 * in_flight claim (lastAttemptAt = now, lease = retryTimeout + 30 s), so every
 * delivery taken by handleQueue defers instead of POSTing. `failSelect`
 * switches to the poison path (unexpected error before any claim).
 */
function createDeferOrm(opts?: { failSelect?: boolean }) {
  const deliveries: Record<string, unknown>[] = [
    {
      id: 'seed',
      webhookId: 'webhook-1',
      eventId: 'event-defer-1',
      eventType: 'entry.created',
      payload: {},
      status: 'in_flight',
      attempts: 1,
      lastAttemptAt: new Date().toISOString(),
      nextRetryAt: null,
      responseStatus: 0,
      responseBody: '',
      createdAt: new Date().toISOString(),
    },
  ]
  const selectChain = {
    from: vi.fn().mockImplementation((table: unknown) => {
      const chain: Record<string, unknown> = {}
      chain.where = vi.fn().mockReturnValue(chain)
      chain.limit = vi.fn().mockReturnValue(chain)
      chain.all = vi.fn().mockImplementation(async () => {
        if (opts?.failSelect) throw new Error('D1 exploded')
        if (table === webhooks) return [{ ...WEBHOOK_ROW }]
        return deliveries.map((d) => ({ ...d }))
      })
      return chain
    }),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: vi.fn(),
  }
  return {
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockImplementation((v: Record<string, unknown>) => {
        deliveries.push(v)
        return Promise.resolve(undefined)
      }),
    })),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockImplementation((patch: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation(async () => {
          if (deliveries[0]) Object.assign(deliveries[0], patch)
          return { meta: { changes: 1 } }
        }),
      })),
    })),
    deliveries,
  }
}

function createMessage(attempts: number) {
  const message: WebhookQueueMessage = {
    webhookId: 'webhook-1',
    eventPayload: {
      id: 'event-defer-1',
      event: 'entry.created',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    },
    webhookUrl: 'https://example.com/webhook',
    maxRetries: 5,
    timeout: 30,
    tenantId: 'global',
  }
  return {
    id: `msg-defer-${attempts}`,
    timestamp: new Date(),
    body: message,
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

function createBatch(messages: ReturnType<typeof createMessage>[]) {
  return {
    messages,
    queue: 'edgecms-webhook-queue',
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  } as unknown as MessageBatch<WebhookQueueMessage>
}

function consoleEvents(spy: { mock: { calls: unknown[][] } }) {
  return (spy.mock.calls as unknown[][]).map((call) => {
    try {
      return JSON.parse(String(call[0])) as { message: string } & Record<string, unknown>
    } catch {
      return { message: String(call[0]) }
    }
  })
}

describe('final platform delivery dead-letters deferred messages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
  })

  it('writes a dead_deliveries row on the LAST delivery instead of letting the message leave silently', async () => {
    const { db: deadDb, prepareCalls } = createDeadLetterDb()
    const env = { DB: deadDb } as unknown as Env
    const orm = createDeferOrm()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)

    // Deferral 1 (attempts=1): real redelivery will follow — plain defer.
    const first = createMessage(1)
    await handleQueue(createBatch([first]), env)
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 30 })
    expect(first.ack).not.toHaveBeenCalled()
    expect(prepareCalls).toHaveLength(0)

    // Deferral 2 (attempts=2): still inside the platform budget.
    const second = createMessage(2)
    await handleQueue(createBatch([second]), env)
    expect(second.retry).toHaveBeenCalledWith({ delaySeconds: 30 })
    expect(prepareCalls).toHaveLength(0)
    expect(second.ack).not.toHaveBeenCalled()

    // Final platform delivery (attempts = max_retries + 1): msg.retry() here
    // would route to the unconsumed DLQ with no dead_deliveries trace. The
    // consumer must persist first and only then ack.
    const final = createMessage(LAST_FINAL_ATTEMPTS)
    await handleQueue(createBatch([final]), env)

    expect(final.retry).not.toHaveBeenCalled()
    expect(prepareCalls).toHaveLength(1)
    expect(prepareCalls[0]!.sql).toContain('INSERT INTO dead_deliveries')
    // bind order: id, queue, payload, error, attempts, created_at, tenant_id
    expect(prepareCalls[0]!.args[1]).toBe('webhook-delivery')
    expect(JSON.parse(prepareCalls[0]!.args[2] as string)).toMatchObject({ webhookId: 'webhook-1' })
    expect(prepareCalls[0]!.args[4]).toBe(LAST_FINAL_ATTEMPTS)
    expect(final.ack).toHaveBeenCalledTimes(1)
    // The deferred branch must not fabricate a second ledger row.
    expect(orm.deliveries).toHaveLength(1)
  })

  it('on the final delivery with a failed dead-letter write: no ack, no fake retry, and the loss is logged by event name', async () => {
    // env.DB without a usable prepare(): recordDeadDelivery returns false.
    const env = {} as unknown as Env
    const orm = createDeferOrm()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const final = createMessage(LAST_FINAL_ATTEMPTS)
    await handleQueue(createBatch([final]), env)

    // Never ack without a stored row — and never call retry() as if the
    // platform would honor it on the final delivery.
    expect(final.ack).not.toHaveBeenCalled()
    expect(final.retry).not.toHaveBeenCalled()

    const lost = consoleEvents(errorSpy).find(
      (entry) => entry.message === 'webhook_delivery_dead_letter_payload_lost'
    )
    expect(lost).toBeDefined()
    expect(lost).toEqual(
      expect.objectContaining({ webhookId: 'webhook-1', attempts: LAST_FINAL_ATTEMPTS })
    )

    errorSpy.mockRestore()
  })

  it('poison path on the final delivery with a failed dead-letter write: no ack, no fake retry, loss logged', async () => {
    // select throws -> unexpected-error catch; dead-letter DB rejects -> the
    // persist attempt fails on the FINAL delivery. Pre-change this called
    // msg.retry({ delaySeconds: 60 }) as if the message would come back.
    const { db: deadDb, prepareCalls } = createDeadLetterDb({ failRun: true })
    const env = { DB: deadDb } as unknown as Env
    const orm = createDeferOrm({ failSelect: true })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const final = createMessage(LAST_FINAL_ATTEMPTS)
    await handleQueue(createBatch([final]), env)

    expect(final.ack).not.toHaveBeenCalled()
    expect(final.retry).not.toHaveBeenCalled()
    // The helper still attempts the durable write exactly once.
    expect(prepareCalls).toHaveLength(1)
    const lost = consoleEvents(errorSpy).find(
      (entry) => entry.message === 'webhook_delivery_dead_letter_payload_lost'
    )
    expect(lost).toBeDefined()

    errorSpy.mockRestore()
  })

  it('a still-honored retry before the ceiling keeps deferring without a dead-letter write', async () => {
    // Attempts strictly below the final delivery must be untouched by the gate:
    // no dead_deliveries write, no ack, retry({ delaySeconds: 30 }).
    const { db: deadDb, prepareCalls } = createDeadLetterDb()
    const env = { DB: deadDb } as unknown as Env
    const orm = createDeferOrm()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)

    for (const attempts of [3, LAST_FINAL_ATTEMPTS - 1]) {
      const msg = createMessage(attempts)
      await handleQueue(createBatch([msg]), env)
      expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 30 })
      expect(msg.ack).not.toHaveBeenCalled()
    }
    expect(prepareCalls).toHaveLength(0)
  })
})

describe('normal successful delivery is not double-recorded by the shared gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
  })

  it('success writes exactly one ledger row, acks once, and never touches dead_deliveries', async () => {
    mockFetch.mockResolvedValue(new Response('OK', { status: 200 }))
    const { db: deadDb, prepareCalls } = createDeadLetterDb()
    const env = { DB: deadDb } as unknown as Env
    const orm = createDeferOrm()
    // Clear the seeded live claim so this delivery is claimed fresh, POSTed,
    // and finalized as 'delivered'.
    orm.deliveries.length = 0
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)

    const msg = createMessage(1)
    await handleQueue(createBatch([msg]), env)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(orm.deliveries).toHaveLength(1)
    expect(orm.deliveries[0]).toMatchObject({ status: 'delivered', attempts: 1 })
    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
    expect(prepareCalls).toHaveLength(0)
  })
})
