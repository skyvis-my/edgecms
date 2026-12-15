import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle } from 'drizzle-orm/d1'
import { createMockQueue } from '../../../test-utils'
import { eventBus, type EventType } from '../../webhooks/event-bus'

const { initWebhookProducer, invalidateWebhookSubscriptionCache } = await import(
  `../../webhooks/queue-producer`
)

vi.mock('drizzle-orm/d1', () => ({
  drizzle: vi.fn(),
}))

const SETTLE_MS = 100

type MockWebhookRow = {
  id: string
  tenantId?: string
  url: string
  events: string[]
  secret: string
  headers: Record<string, string> | null
  enabled: boolean
  retryMaxRetries: number
  retryTimeout: number
}

type MockEventPayload = {
  before?: unknown
  after?: unknown
  metadata?: unknown
}

function mockWebhook(overrides: Partial<MockWebhookRow> & { id: string }): MockWebhookRow {
  return {
    url: `https://example.com/${overrides.id}`,
    events: ['entry.created'],
    secret: `secret-${overrides.id}`,
    headers: null,
    enabled: true,
    retryMaxRetries: 5,
    retryTimeout: 30,
    ...overrides,
  }
}

function scopedEvent(syncChannel: string, after: unknown = { id: 'entry-1' }): MockEventPayload {
  return { after, metadata: { syncChannel } }
}

function createMockDrizzleDb(opts: { allResult?: unknown[]; allError?: Error }) {
  const rows = opts.allResult ?? []
  const selectChainBase = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    all: opts.allError
      ? vi.fn().mockRejectedValue(opts.allError)
      : vi.fn().mockResolvedValue(rows),
  }
  const selectChain = Object.assign(Promise.resolve(rows), selectChainBase)

  return {
    select: vi.fn().mockReturnValue(selectChain),
  }
}

describe('initWebhookProducer', () => {
  let mockDb: D1Database
  let mockQueue: Queue
  let mockOrm: ReturnType<typeof createMockDrizzleDb>

  beforeEach(() => {
    mockDb = {} as D1Database
    mockQueue = createMockQueue()
    mockOrm = createMockDrizzleDb({ allResult: [] })

    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)

    eventBus.removeAllListeners()

    vi.clearAllMocks()
  })

  function initProducer(opts: { rows?: MockWebhookRow[]; dbError?: Error } = {}): void {
    mockOrm = createMockDrizzleDb(
      opts.dbError ? { allError: opts.dbError } : { allResult: opts.rows ?? [] },
    )
    ;(drizzle as unknown as ReturnType<typeof vi.fn>).mockReturnValue(mockOrm)
    initWebhookProducer(eventBus, mockDb, mockQueue)
  }

  function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  }

  async function emitEvent(eventType: EventType, data: MockEventPayload): Promise<void> {
    await eventBus.emit(eventType, data)
    await settle()
  }

  function firstBatchMessages(): unknown[] {
    return (mockQueue.sendBatch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] ?? []
  }

  function expectSingleEnqueuedBody(body: Record<string, unknown>): void {
    expect(mockQueue.sendBatch).toHaveBeenCalledTimes(1)
    expect(mockQueue.sendBatch).toHaveBeenCalledWith([{ body: expect.objectContaining(body) }])
  }

  function expectNothingEnqueued(): void {
    expect(mockQueue.sendBatch).not.toHaveBeenCalled()
  }

  async function expectMalformedScopeDropped(metadata: Record<string, unknown>): Promise<void> {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initProducer({
      rows: [mockWebhook({ id: 'webhook-1', tenantId: 'global', events: ['entry.updated'] })],
    })

    await emitEvent('entry.updated', { after: { id: 'entry-1' }, metadata })

    expectNothingEnqueued()
    {
      const entry = consoleWarnSpy.mock.calls
        .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
        .find((e: any) => e?.message === 'webhook_enqueue_malformed_scope_dropped')
      expect(entry).toMatchObject({ eventType: 'entry.updated' })
    }
    consoleWarnSpy.mockRestore()
  }

  it('registers listeners for all event types', async () => {
    initProducer()

    await emitEvent('entry.created', scopedEvent('global'))

    expect(mockOrm.select).toHaveBeenCalledTimes(1)
    expect(Object.keys(mockOrm.select.mock.calls[0]?.[0] ?? {}).sort()).toEqual([
      'events', 'id', 'retryMaxRetries', 'retryTimeout', 'tenantId', 'url',
    ])
  })

  it('queries for enabled webhooks matching the event type', async () => {
    initProducer({
      rows: [
        mockWebhook({
          id: 'webhook-1',
          url: 'https://example.com/webhook1',
          events: ['entry.created', 'entry.updated'],
          secret: 'secret-1',
          headers: { 'X-Custom': 'value1' },
        }),
        mockWebhook({
          id: 'webhook-2',
          events: ['entry.deleted'],
          retryMaxRetries: 3,
          retryTimeout: 20,
        }),
      ],
    })

    await emitEvent('entry.created', scopedEvent('global'))

    expectSingleEnqueuedBody({
      webhookId: 'webhook-1',
      webhookUrl: 'https://example.com/webhook1',
      maxRetries: 3,
      timeout: 30,
    })
    // Secrets/auth headers must not persist in queue bodies (consumer re-reads D1).
    const enqueued = firstBatchMessages()[0] as { body: Record<string, unknown> }
    expect(enqueued.body).not.toHaveProperty('webhookSecret')
    expect(enqueued.body).not.toHaveProperty('webhookHeaders')
  })

  it('enqueues messages for all matching webhooks', async () => {
    initProducer({
      rows: [
        mockWebhook({ id: 'webhook-1', events: ['entry.created', 'entry.updated'] }),
        mockWebhook({ id: 'webhook-2', events: ['entry.created'] }),
      ],
    })

    await emitEvent('entry.created', scopedEvent('global'))

    expect(mockQueue.sendBatch).toHaveBeenCalledTimes(1)
    expect(firstBatchMessages()).toHaveLength(2)
  })

  it('clamps delivery retries to queue consumer maximum', async () => {
    initProducer({ rows: [mockWebhook({ id: 'webhook-1', retryMaxRetries: 9 })] })

    await emitEvent('entry.created', scopedEvent('global'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-1', maxRetries: 3 })
  })

  it('queries tenant-predicated subscriptions per event (no shared all-tenants cache)', async () => {
    initProducer({
      rows: [mockWebhook({ id: 'webhook-1', events: ['entry.created', 'entry.updated'] })],
    })

    await eventBus.emit('entry.created', scopedEvent('global'))
    await eventBus.emit('entry.updated', scopedEvent('global'))
    await settle()

    expect(mockOrm.select).toHaveBeenCalledTimes(2)
    expect(mockQueue.sendBatch).toHaveBeenCalledTimes(2)
  })

  it('re-queries per event, so subscription changes apply without any invalidation', async () => {
    initProducer({ rows: [mockWebhook({ id: 'webhook-1' })] })

    await eventBus.emit('entry.created', scopedEvent('global'))
    invalidateWebhookSubscriptionCache()
    await eventBus.emit('entry.created', scopedEvent('global', { id: 'entry-2' }))
    await settle()

    expect(mockOrm.select).toHaveBeenCalledTimes(2)
    expect(mockQueue.sendBatch).toHaveBeenCalledTimes(2)
  })

  it('does not enqueue disabled webhooks', async () => {
    initProducer({ rows: [mockWebhook({ id: 'webhook-1' })] })

    await emitEvent('entry.created', scopedEvent('global'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-1' })
  })

  it('includes full event payload in queue message', async () => {
    initProducer({ rows: [mockWebhook({ id: 'webhook-1', events: ['entry.updated'] })] })

    await emitEvent('entry.updated', {
      before: { id: 'entry-1', title: 'Old Title' },
      after: { id: 'entry-1', title: 'New Title' },
      metadata: { userId: 'user-1', source: 'admin', syncChannel: 'global' },
    })

    expectSingleEnqueuedBody({
      eventPayload: expect.objectContaining({
        id: expect.any(String),
        event: 'entry.updated',
        timestamp: expect.any(String),
        data: {
          before: { id: 'entry-1', title: 'Old Title' },
          after: { id: 'entry-1', title: 'New Title' },
          metadata: { userId: 'user-1', source: 'admin', syncChannel: 'global' },
        },
      }),
    })
  })

  it('propagates tenant scope from event metadata into queue message', async () => {
    initProducer({
      rows: [mockWebhook({ id: 'webhook-1', tenantId: 'tenant-acme', events: ['entry.updated'] })],
    })

    await emitEvent('entry.updated', scopedEvent('tenant-acme'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-1', tenantId: 'tenant-acme' })
  })

  it('drops event when metadata.syncChannel is missing', async () => {
    await expectMalformedScopeDropped({})
  })

  it('drops event when metadata.syncChannel is blank', async () => {
    await expectMalformedScopeDropped({ syncChannel: '   ' })
  })

  it('tenant event enqueues only matching tenant webhooks', async () => {
    initProducer({
      rows: [
        mockWebhook({ id: 'webhook-tenant-acme', tenantId: 'tenant-acme', events: ['entry.updated'] }),
        mockWebhook({ id: 'webhook-global', tenantId: 'global', events: ['entry.updated'] }),
      ],
    })

    await emitEvent('entry.updated', scopedEvent('tenant-acme'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-tenant-acme', tenantId: 'tenant-acme' })
  })

  it('global event enqueues only global webhooks', async () => {
    initProducer({
      rows: [
        mockWebhook({ id: 'webhook-tenant-acme', tenantId: 'tenant-acme', events: ['entry.created'] }),
        mockWebhook({ id: 'webhook-global', tenantId: 'global', events: ['entry.created'] }),
      ],
    })

    await emitEvent('entry.created', scopedEvent('global'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-global', tenantId: 'global' })
  })

  it('mixed subscriptions remain strictly isolated by tenant scope', async () => {
    initProducer({
      rows: [
        mockWebhook({ id: 'webhook-tenant-acme', tenantId: 'tenant-acme', events: ['entry.updated'] }),
        mockWebhook({ id: 'webhook-tenant-contoso', tenantId: 'tenant-contoso', events: ['entry.updated'] }),
        mockWebhook({ id: 'webhook-global', tenantId: 'global', events: ['entry.updated'] }),
      ],
    })

    await emitEvent('entry.updated', scopedEvent('tenant-contoso'))

    expectSingleEnqueuedBody({ webhookId: 'webhook-tenant-contoso', tenantId: 'tenant-contoso' })
  })

  it('handles database errors gracefully', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    initProducer({ dbError: new Error('Database error') })

    await emitEvent('entry.created', scopedEvent('global'))

    expect(consoleErrorSpy).toHaveBeenCalled()
    expectNothingEnqueued()

    consoleErrorSpy.mockRestore()
  })
})
