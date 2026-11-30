/**
 * r3b-vector-teardown / D1a — the AI command plane must tear down Vectorize
 * vectors when an entry leaves the published state.
 *
 * LIVE gap: `handlePublishNow` schedules `ragService.indexPublishedEntry`
 * (publishing-handlers.ts:48-52), but nothing in the command plane ever calls
 * `ragService.removeEntryVectors` — grep proves its only call site is
 * `runPublishingEffects` (publishing-effects.ts:285), which the REST controller
 * supplies and command handlers deliberately do not (publishing-effects.ts:26-29).
 * `commands/engine.ts handlePostExecution` does cache/CDN/webhook work only, no RAG.
 * Consequence: unpublishNow leaves `content:<tenant>:<entry>` in the index, so
 * unpublished content stays retrievable through RAG forever.
 *
 * Note the fix is NOT "pass effects to entriesService.update": the engine owns
 * webhooks/invalidation/audit for the command path and passing a context there
 * double-fires them. The symmetric fix is the direct deferred call, mirroring
 * the publish leg.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandContext } from '../../../commands/engine'

const { handlePublishNow, handleUnpublishNow } = await import(
  `../../../commands/handlers/publishing-handlers?bypass=${Date.now()}`
)

vi.mock('@/entries/entries.service', () => ({
  entriesService: { findById: vi.fn(), update: vi.fn() },
}))
vi.mock('@/scheduling/lifecycle.service', () => ({
  validateTransition: vi.fn(),
}))
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn(),
    removeEntryVectors: vi.fn(),
  },
}))

import { entriesService } from '@/entries/entries.service'
import { ragService } from '@/ai/rag.service'
import * as lifecycleService from '@/scheduling/lifecycle.service'

const mockService = entriesService as unknown as {
  findById: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
}
const mockRag = ragService as unknown as {
  indexPublishedEntry: ReturnType<typeof vi.fn>
  removeEntryVectors: ReturnType<typeof vi.fn>
}
const mockLifecycle = lifecycleService as unknown as {
  validateTransition: ReturnType<typeof vi.fn>
}

/**
 * `scheduleDeferredWork` detaches with `void` when no `waitUntil` exists, which
 * makes the assertion racy. A real ExecutionContext makes the deferred leg
 * awaitable, exactly as in production.
 */
function ctxWithWaitUntil(tenantScope?: string): {
  ctx: CommandContext
  settled: () => Promise<void>
} {
  const pending: Promise<unknown>[] = []
  const ctx: CommandContext = {
    db: {} as unknown as Database,
    env: { ASSET_VECTORS: {} } as unknown as Env,
    actor: { userId: 'user1', source: 'admin' },
    tenantScope,
    executionCtx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) },
  }
  return { ctx, settled: () => Promise.allSettled(pending).then(() => undefined) }
}

function stubTransition(from: string, to: string) {
  mockService.findById.mockResolvedValue({ success: true, data: { id: 'e1', status: from } })
  mockLifecycle.validateTransition.mockReturnValue({ valid: true })
  mockService.update.mockResolvedValue({ success: true, data: { id: 'e1', status: to } })
}

describe('publishing command handlers: Vectorize teardown contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRag.indexPublishedEntry.mockResolvedValue(true)
    mockRag.removeEntryVectors.mockResolvedValue(true)
  })

  it('handleUnpublishNow tears down Vectorize vectors when an entry leaves published', async () => {
    const { ctx, settled } = ctxWithWaitUntil('tenant-a')
    stubTransition('published', 'draft')

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })
    await settled()

    expect(result.success).toBe(true)
    expect(mockRag.removeEntryVectors).toHaveBeenCalledTimes(1)
    expect(mockRag.removeEntryVectors).toHaveBeenCalledWith(
      ctx.db,
      ctx.env,
      'e1',
      'tenant-a'
    )
  })

  it('handleUnpublishNow also reclaims vectors from a scheduled entry (idempotent, closes partial-failure residue)', async () => {
    const { ctx, settled } = ctxWithWaitUntil('tenant-a')
    stubTransition('scheduled', 'draft')

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })
    await settled()

    expect(result.success).toBe(true)
    expect(mockRag.removeEntryVectors).toHaveBeenCalledWith(ctx.db, ctx.env, 'e1', 'tenant-a')
  })

  it('vector teardown is best-effort: a throwing removeEntryVectors never fails the committed unpublish', async () => {
    const { ctx, settled } = ctxWithWaitUntil('tenant-a')
    stubTransition('published', 'draft')
    mockRag.removeEntryVectors.mockRejectedValue(new Error('vectorize unavailable'))

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })
    await settled()

    expect(result.success).toBe(true)
  })

  it('does not touch the index when the write itself fails', async () => {
    const { ctx, settled } = ctxWithWaitUntil('tenant-a')
    mockService.findById.mockResolvedValue({ success: true, data: { id: 'e1', status: 'published' } })
    mockLifecycle.validateTransition.mockReturnValue({ valid: true })
    mockService.update.mockResolvedValue({
      success: false,
      error: { code: 'VERSION_CONFLICT', message: 'stale' },
    })

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })
    await settled()

    expect(result.success).toBe(false)
    expect(mockRag.removeEntryVectors).not.toHaveBeenCalled()
  })

  it('handlePublishNow still indexes on the publish leg (guards against a swap rather than an addition)', async () => {
    const { ctx, settled } = ctxWithWaitUntil('tenant-a')
    stubTransition('draft', 'published')

    const result = await handlePublishNow(ctx, { entryId: 'e1' })
    await settled()

    expect(result.success).toBe(true)
    expect(mockRag.indexPublishedEntry).toHaveBeenCalledWith(ctx.db, ctx.env, 'e1', 'tenant-a')
    expect(mockRag.removeEntryVectors).not.toHaveBeenCalled()
  })
})
