/**
 * Round 5: the engine is the emit site that gives a webhook delivery its
 * inbound-request trace. `deriveWebhookEvent` threads `ctx.requestMeta.requestId`
 * into `metadata.requestId` (engine.ts:913), and the queue producer prefers that
 * over the event id (queue-producer.ts:122) — but nothing pinned the engine half,
 * so both files carried a comment claiming the branch was inert. These cases close
 * the loop through the public boundaries only: the emitted event and the committed
 * outbox payload, then `toQueueMessages` as the consumer of that metadata.
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '../../commands/engine'
import { webhookOutbox } from '../../database/schema/webhooks.schema'

mock.module('@/commands/handlers/entry-handlers', () => ({
  handleCreateEntry: vi.fn(),
  handleUpdateEntry: vi.fn(),
  handleDeleteEntry: vi.fn(),
  handleBulkUpdate: vi.fn(),
  handleUpdateSingleton: vi.fn(),
}))
mock.module('@/commands/handlers/publishing-handlers', () => ({
  handlePublishNow: vi.fn(),
  handleUnpublishNow: vi.fn(),
  handleSchedulePublish: vi.fn(),
  handleScheduleUnpublish: vi.fn(),
  handleCancelSchedule: vi.fn(),
}))
mock.module('@/commands/handlers/relation-handlers', () => ({
  handleLinkRelation: vi.fn(),
  handleUnlinkRelation: vi.fn(),
}))
mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockReturnValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))
mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))
mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: { execute: vi.fn() },
}))

import { handleCreateEntry } from '../../commands/handlers/entry-handlers'
import { eventBus, type WebhookEvent } from '../../webhooks/event-bus'
import { toQueueMessages } from '../../webhooks/queue-producer'

const { executeCommand } = await import(`../../commands/engine?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>

const TRACE = '4bf92f35-77b3-4da6-a3ce-929d0e0e4736'

const SUBSCRIBER = {
  id: 'webhook-1',
  tenantId: 'global',
  url: 'https://example.com/hook',
  secret: 'super-secret-do-not-enqueue',
  headers: {},
  events: ['entry.created'],
  enabled: true,
} as unknown as Parameters<typeof toQueueMessages>[0][number]

function makeBatchDb() {
  const builders: { table: unknown; values: Record<string, unknown> }[] = []
  const batches: unknown[][] = []
  const db = {
    insert: vi.fn((table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        const builder = { table, values: v }
        builders.push(builder)
        return builder
      },
    })),
    batch: vi.fn(async (qs: unknown[]) => {
      batches.push(qs)
      return []
    }),
  } as unknown as Database
  return { db, builders, batches }
}

/** Rebuild the event the way the bus/relay hands it to the producer. */
function emittedEvent(call: unknown[] | undefined): WebhookEvent {
  const data = call?.[1] as WebhookEvent['data'] & { metadata?: Record<string, unknown> }
  const id = typeof data?.metadata?.outboxEventId === 'string' ? data.metadata.outboxEventId : 'event-id'
  return {
    id,
    event: call?.[0] as WebhookEvent['event'],
    timestamp: '2026-01-01T00:00:00.000Z',
    data,
  }
}

async function runCommand(ctx: Partial<CommandContext>) {
  const { db, builders } = makeBatchDb()
  const result = await executeCommand(
    {
      db,
      actor: { userId: 'user1', source: 'admin' },
      // Fixture flag (same contract as engine-outbox.test.ts): this batch-only
      // double cannot serve a role lookup. RBAC is covered elsewhere.
      trustedInternal: true,
      ...ctx,
    } as CommandContext,
    {
      type: 'createEntry',
      payload: { collectionId: 'c1', data: {} },
      actor: { userId: 'user1', source: 'admin' },
      timestamp: new Date().toISOString(),
    }
  )
  const outbox = builders.find((b) => b.table === webhookOutbox)
  const payload = outbox?.values.payload as { metadata?: Record<string, unknown> } | undefined
  return { result, emitted: payload }
}

describe('engine propagates the inbound request trace into webhook metadata', () => {
  let emitSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    emitSpy = vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    mockCreateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('carries ctx.requestMeta.requestId into the emitted event metadata', async () => {
    await runCommand({ requestMeta: { requestId: TRACE, pathname: '/api/admin/commands', method: 'POST' } })
    expect(emitSpy).toHaveBeenCalledTimes(1)
    const emitted = emitSpy.mock.calls[0]?.[1] as WebhookEvent['data'] | undefined
    expect((emitted?.metadata as Record<string, unknown> | undefined)?.requestId).toBe(TRACE)
  })

  it('carries it into the committed outbox payload too, so a relayed row keeps the trace', async () => {
    const { emitted } = await runCommand({ requestMeta: { requestId: TRACE } })
    expect((emitted?.metadata as Record<string, unknown> | undefined)?.requestId).toBe(TRACE)
  })

  it('ends at a queue message carrying the request trace as originRequestId under an event-anchored correlationId', async () => {
    await runCommand({ requestMeta: { requestId: TRACE } })
    const ev = emittedEvent(emitSpy.mock.calls[0])
    const messages = toQueueMessages([SUBSCRIBER], ev)
    expect(messages).not.toBeNull()
    expect(messages![0]!.correlationId).toBe(ev.id)
    expect(messages![0]!.originRequestId).toBe(TRACE)
  })

  it('omits the field when there is no inbound request, leaving the event-id anchor', async () => {
    await runCommand({})
    const ev = emittedEvent(emitSpy.mock.calls[0])
    expect((ev.data.metadata as Record<string, unknown>).requestId).toBeUndefined()
    const messages = toQueueMessages([SUBSCRIBER], ev)
    expect(messages![0]!.correlationId).toBe(ev.id)
  })
})
