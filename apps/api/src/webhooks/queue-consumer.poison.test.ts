/**
 * Regression tests: webhook queue poison-message handling.
 *
 * - Unexpected processing errors retry with backoff delay (never hot-loop).
 * - After the retry budget is exhausted the message is persisted to
 *   dead_deliveries via raw D1 SQL and acked (never silently dropped).
 * - Outbound fetch refuses redirects (redirect: 'manual', 3xx rejected).
 * - Queue bodies produced by toQueueMessages carry no secret/auth headers.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import type { WebhookQueueMessage } from './queue-producer'
import { toQueueMessages } from './queue-producer'

const { handleQueue } = await import(`./queue-consumer?bypass=${Date.now()}`)

const mockFetch = vi.fn()
global.fetch = mockFetch as unknown as typeof fetch

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

type PrepareCall = { sql: string; args: unknown[] }

function createDeadLetterDb() {
  const prepareCalls: PrepareCall[] = []
  const db = {
    prepare: vi.fn((sql: string) => ({
      bind: (...args: unknown[]) => {
        prepareCalls.push({ sql, args })
        return { run: vi.fn().mockResolvedValue({ success: true }) }
      },
    })),
  }
  return { db: db as unknown as D1Database, prepareCalls }
}

function createOrm(opts?: { failSelect?: boolean; webhookRows?: Record<string, unknown>[] }) {
  const insertValues: Record<string, unknown>[] = []
  const webhookRows = opts?.webhookRows ?? [
    {
      id: 'webhook-1',
      tenantId: 'global',
      url: 'https://example.com/webhook',
      secret: 'db-secret',
      headers: null,
      enabled: true,
      retryMaxRetries: 5,
      retryTimeout: 30,
    },
  ]
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: opts?.failSelect
      ? vi.fn().mockRejectedValue(new Error('D1 exploded'))
      : vi.fn().mockResolvedValue(webhookRows),
  }
  return {
    select: vi.fn().mockReturnValue(selectChain),
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn((value: Record<string, unknown>) => {
        insertValues.push(value)
        return Promise.resolve(undefined)
      }),
    })),
    update: vi.fn(() => ({
      set: (value: Record<string, unknown>) => ({
        where: async () => {
          Object.assign(insertValues[0]!, value)
          return { meta: { changes: 1 } }
        },
      }),
    })),
    insertValues,
  }
}

function createMessage(attempts: number) {
  const message: WebhookQueueMessage = {
    webhookId: 'webhook-1',
    eventPayload: {
      id: 'event-1',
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
    id: 'msg-1',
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

describe('queue consumer poison-message handling', () => {
  let prepareCalls: PrepareCall[]
  let mockEnv: Env

  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
    const deadLetterDb = createDeadLetterDb()
    prepareCalls = deadLetterDb.prepareCalls
    mockEnv = { DB: deadLetterDb.db } as unknown as Env
  })

  it('retries unexpected processing errors with backoff delay, not immediately', async () => {
    const orm = createOrm({ failSelect: true })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    const msg = createMessage(1)

    await handleQueue(createBatch([msg]), mockEnv)

    expect(msg.retry).toHaveBeenCalledTimes(1)
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) })
    const poisonRetryDelay = (msg.retry as unknown as { mock: { calls: Array<Array<{ delaySeconds: number }>> } }).mock.calls[0]?.[0]?.delaySeconds
    expect(poisonRetryDelay).toBeGreaterThanOrEqual(8)
    expect(poisonRetryDelay).toBeLessThanOrEqual(12)
    expect(msg.ack).not.toHaveBeenCalled()
    expect(prepareCalls).toHaveLength(0)
  })

  it('escalates backoff with the attempt count', async () => {
    const orm = createOrm({ failSelect: true })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    const msg = createMessage(2)

    await handleQueue(createBatch([msg]), mockEnv)

    // attempt 2 -> 10 * 3^1 = 30s base, jittered +/-15% (attempt 3 = budget, dead-letters)
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: expect.any(Number) })
    const poisonRetryDelay = (msg.retry as unknown as { mock: { calls: Array<Array<{ delaySeconds: number }>> } }).mock.calls[0]?.[0]?.delaySeconds
    expect(poisonRetryDelay).toBeGreaterThanOrEqual(25)
    expect(poisonRetryDelay).toBeLessThanOrEqual(35)
    expect(msg.ack).not.toHaveBeenCalled()
  })

  it('persists poison messages to dead_deliveries after the retry budget and acks', async () => {
    const orm = createOrm({ failSelect: true })
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    const msg = createMessage(3) // 3rd attempt = QUEUE_MAX_RETRIES budget

    await handleQueue(createBatch([msg]), mockEnv)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
    expect(prepareCalls).toHaveLength(1)
    const call = prepareCalls[0] as PrepareCall
    expect(call.sql).toContain('INSERT INTO dead_deliveries')
    expect(call.sql).toContain('id, queue, payload, error, attempts, created_at')
    // bind order: id, queue, payload, error, attempts, created_at
    expect(call.args[1]).toBe('webhook-delivery')
    expect(JSON.parse(call.args[2] as string)).toMatchObject({ webhookId: 'webhook-1' })
    expect(call.args[3]).toContain('D1 exploded')
    expect(call.args[4]).toBe(3)
    expect(typeof call.args[5]).toBe('number')
  })

  it('dead-letters exhausted delivery failures too (not silently dropped)', async () => {
    const orm = createOrm()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    mockFetch.mockResolvedValue(new Response('server error', { status: 500 }))
    const msg = createMessage(5) // attempt 5 reaches maxRetries

    await handleQueue(createBatch([msg]), mockEnv)

    expect(msg.ack).toHaveBeenCalledTimes(1)
    expect(msg.retry).not.toHaveBeenCalled()
    expect(orm.insertValues.some((v) => v.status === 'failed')).toBe(true)
    expect(prepareCalls).toHaveLength(1)
    expect((prepareCalls[0] as PrepareCall).sql).toContain('INSERT INTO dead_deliveries')
  })
})

describe('queue consumer redirect refusal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFetch.mockReset()
  })

  it('fetches with redirect: manual and treats 3xx as a failed delivery', async () => {
    const deadLetterDb = createDeadLetterDb()
    const mockEnv = { DB: deadLetterDb.db } as unknown as Env
    const orm = createOrm()
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(orm)
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { Location: 'https://evil.internal/' } })
    )
    const msg = createMessage(1)

    await handleQueue(createBatch([msg]), mockEnv)

    expect(mockFetch).toHaveBeenCalledWith(
      'https://example.com/webhook',
      expect.objectContaining({ redirect: 'manual' })
    )
    // Not delivered: redirect refusal is permanent (we never follow
    // redirects), so the delivery finalizes immediately — failed ledger
    // row + dead_deliveries insert + ack — instead of burning retries.
    expect(msg.retry).not.toHaveBeenCalled()
    expect(msg.ack).toHaveBeenCalledTimes(1)
    const recorded = orm.insertValues.find((v) => v.status === 'failed') as
      | Record<string, unknown>
      | undefined
    expect(recorded).toBeDefined()
    expect(recorded!.responseStatus).toBe(302)
    expect(String(recorded!.responseBody)).toContain('redirect')
    expect(
      deadLetterDb.prepareCalls.some((c) => String(c.sql).includes('INSERT INTO dead_deliveries'))
    ).toBe(true)
  })
})

describe('queue producer secret stripping', () => {
  it('queue bodies carry no webhookSecret or webhookHeaders', () => {
    const event = {
      id: 'event-1',
      event: 'entry.created' as const,
      timestamp: '2026-01-01T00:00:00.000Z',
      data: { after: { id: 'entry-1' }, metadata: { syncChannel: 'global' } },
    }
    const rows = [
      {
        id: 'webhook-1',
        tenantId: 'global',
        url: 'https://example.com/webhook',
        secret: 'super-secret',
        headers: { Authorization: 'Bearer secret-token' },
        enabled: true,
        events: ['entry.created'],
        retryMaxRetries: 5,
        retryTimeout: 30,
      },
    ] as unknown as Parameters<typeof toQueueMessages>[0]

    const messages = toQueueMessages(rows, event)

    expect(messages).not.toBeNull()
    expect(messages).toHaveLength(1)
    const body = (messages as WebhookQueueMessage[])[0] as WebhookQueueMessage
    expect(body.webhookId).toBe('webhook-1')
    expect('webhookSecret' in body).toBe(false)
    expect('webhookHeaders' in body).toBe(false)
    expect(JSON.stringify(body)).not.toContain('super-secret')
    expect(JSON.stringify(body)).not.toContain('secret-token')
  })
})
