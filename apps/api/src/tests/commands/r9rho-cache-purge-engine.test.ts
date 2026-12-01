/**
 * ROUND 9 LANE ρ — the command engine must not record a purge certification for a
 * cache invalidation that did not happen.
 *
 * Before this lane, `commands/engine.ts` assigned `ctx.invalidatedCacheTags = cacheTags`
 * BEFORE the KV purge was attempted (engine.ts:1152) and the failure paths never
 * retracted it:
 *  - an `invalidateByTags` THROW was caught and only logged (`cache_invalidation_failed`),
 *  - per-tuple KV bumps that failed INSIDE `invalidateByTags` are swallowed by the
 *    helper (invalidation.service.ts:169-175) and were not reported at all,
 *  - with no KV binding the purge was never even attempted.
 * `commands.controller.ts:208-212` turns that ctx field into the response headers
 * Cache-Tag-Purge / X-Cache-Tag-Purge / CF-Cache-Purge, so all three failure shapes
 * still produced a CLEAN certification. The asymmetry rule ("I failed to purge" must
 * never be indistinguishable from "there was nothing to purge") is violated at the
 * source: the ENGINE must only record what it confirmed.
 *
 * This file pins the engine-side contract at the same seam `engine.test.ts` uses
 * (handlers + `@/cache/invalidation.service` mocked, real `executeCommand`):
 *  (A) throw        -> no certification, `cachePurgeFailedTags` = attempted tags,
 *                      `cache_invalidation_failed` log with attribution,
 *                      `command_cache_purge_unconfirmed_total{reason,command}` metric
 *  (B) partial fail -> same shape, reason `kv_invalidate_partial`
 *  (C) clean        -> certification EXACTLY as before (proves the feature stays on)
 *  (C2) legacy mock result without `failedKeys` -> treated as zero failures
 *  (D) missing KV   -> no certification (not attempted), `cache_invalidation_skipped`,
 *                      reason `missing_kv_binding`, helper never called
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '../../commands/engine'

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

mock.module('@/commands/diff.service', () => ({
  computeDiff: vi.fn(),
}))

const invalidateMock = mock(
  async (_db: unknown, _kv: unknown, _tags: string[]): Promise<unknown> => ({
    invalidatedKeys: [],
    failedKeys: [],
  })
)

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: mock(async () => ['collection:c1', 'entry:e1']),
  invalidateByTags: invalidateMock,
}))

mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))

mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: {
    execute: vi.fn(),
  },
}))

import { handlePublishNow } from '../../commands/handlers/publishing-handlers'
import { eventBus } from '@/webhooks/event-bus'

const { executeCommand } = await import(`../../commands/engine?bypass=${Date.now()}`)
const { getMetric, resetMetrics } = await import('@/observability/metrics')

const mockPublishNow = handlePublishNow as unknown as ReturnType<typeof mock>

/**
 * Pre-fix `CommandContext` has no `cachePurgeFailedTags`; declaring the intersection
 * locally keeps this file compiling against BOTH the broken and the fixed engine so
 * the RED run is a behavioral failure, not a type error.
 */
type PurgeAwareCtx = CommandContext & {
  invalidatedCacheTags?: string[]
  cachePurgeFailedTags?: string[]
}

const insertValues = vi.fn().mockReturnThis()
const mockInsert = vi.fn().mockReturnValue({ values: insertValues })
const db = { insert: mockInsert } as unknown as Database

function makeCtx(withKv: boolean): PurgeAwareCtx {
  const ctx: PurgeAwareCtx = {
    db,
    actor: { userId: 'user1', source: 'admin' },
    // R2 contract (see engine.test.ts:89-102): internal harness contexts must opt
    // in explicitly or the executor gate fails closed.
    trustedInternal: true,
    requestMeta: {
      requestId: 'req-rho-9',
      pathname: '/api/admin/commands',
      method: 'POST',
    },
  }
  if (withKv) ctx.kv = {} as KVNamespace
  return ctx
}

async function runPublish(ctx: PurgeAwareCtx) {
  return executeCommand(ctx, {
    type: 'publishNow',
    payload: { entryId: 'e1' },
    actor: { userId: 'user1', source: 'admin' },
    timestamp: new Date().toISOString(),
  })
}

/** logger.ts writes JSON lines to console; extract the `message` fields (r5c3 idiom). */
function logMessages(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  return (spy.mock.calls as unknown[][])
    .map((call) => {
      try {
        return JSON.parse(String(call[0])) as Record<string, unknown>
      } catch {
        return {}
      }
    })
    .filter((entry) => typeof entry.message === 'string')
}

let errorSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  resetMetrics()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
  mockPublishNow.mockResolvedValue({
    success: true,
    data: { id: 'e1', status: 'published' },
    auditEntries: [],
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('r9-rho engine: purge certification is recorded only after a confirmed attempt', () => {
  it('(A) an invalidateByTags THROW retracts the certification and marks every attempted tag unconfirmed', async () => {
    invalidateMock.mockRejectedValue(new Error('rho-simulated-d1-read-failure'))
    const ctx = makeCtx(true)

    const result = await runPublish(ctx)

    // The mutation committed: the command result must stay successful (never a 500).
    expect(result.status).toBe('success')
    // But the response must carry NO clean purge certification...
    expect(ctx.invalidatedCacheTags).toBeUndefined()
    // ...and instead the explicit failure marker naming the attempted tags.
    expect(ctx.cachePurgeFailedTags).toEqual(['collection:c1', 'entry:e1'])

    const errors = logMessages(errorSpy)
    const failed = errors.find((entry) => entry.message === 'cache_invalidation_failed')
    expect(failed).toBeDefined()
    // Operator-actionable attribution: which command, which request, how many tags.
    expect(failed?.reason).toBe('kv_invalidate_threw')
    expect(failed?.commandType).toBe('publishNow')
    expect(failed?.tagCount).toBe(2)
    expect(failed?.requestId).toBe('req-rho-9')

    expect(
      getMetric('command_cache_purge_unconfirmed_total', {
        reason: 'kv_invalidate_threw',
        command: 'publishNow',
      })
    ).toBe(1)
  })

  it('(B) per-tuple KV failures reported by invalidateByTags block the certification', async () => {
    // invalidateByTags swallows per-tuple incrementVersion errors internally and
    // only reports them through `failedKeys`; an engine that ignores the return
    // value certifies a purge that half-happened.
    invalidateMock.mockResolvedValue({
      invalidatedKeys: ['t1:snapshot:posts:en:list'],
      failedKeys: ['t1:snapshot:posts:en:entry:e1'],
    })
    const ctx = makeCtx(true)

    const result = await runPublish(ctx)

    expect(result.status).toBe('success')
    expect(ctx.invalidatedCacheTags).toBeUndefined()
    expect(ctx.cachePurgeFailedTags).toEqual(['collection:c1', 'entry:e1'])

    const partial = logMessages(errorSpy).find(
      (entry) => entry.message === 'cache_invalidation_failed'
    )
    expect(partial?.reason).toBe('kv_invalidate_partial')
    expect(partial?.failedKeys).toBe(1)
    expect(
      getMetric('command_cache_purge_unconfirmed_total', {
        reason: 'kv_invalidate_partial',
        command: 'publishNow',
      })
    ).toBe(1)
  })

  it('(C) a fully successful purge STILL certifies every attempted tag (feature not disabled)', async () => {
    invalidateMock.mockResolvedValue({
      invalidatedKeys: ['t1:snapshot:posts:en:list', 't1:snapshot:posts:en:entry:e1'],
      failedKeys: [],
    })
    const ctx = makeCtx(true)

    const result = await runPublish(ctx)

    expect(result.status).toBe('success')
    expect(ctx.invalidatedCacheTags).toEqual(['collection:c1', 'entry:e1'])
    expect(ctx.cachePurgeFailedTags).toBeUndefined()
    expect(
      getMetric('command_cache_purge_unconfirmed_total', {
        reason: 'kv_invalidate_partial',
        command: 'publishNow',
      })
    ).toBe(0)
  })

  it('(C2) a helper result without failedKeys is treated as zero failures (mock/back-compat)', async () => {
    // Every existing engine-suite mock resolves `{ invalidatedKeys: [] }` with no
    // failedKeys property; the engine must not regress those callers into
    // false-failure. (This case passes pre-fix too by design — it is a pin.)
    invalidateMock.mockResolvedValue({ invalidatedKeys: [] })
    const ctx = makeCtx(true)

    const result = await runPublish(ctx)

    expect(result.status).toBe('success')
    expect(ctx.invalidatedCacheTags).toEqual(['collection:c1', 'entry:e1'])
    expect(ctx.cachePurgeFailedTags).toBeUndefined()
  })

  it('(D) no KV binding: the purge was never attempted, so it must not be certified', async () => {
    const ctx = makeCtx(false)

    const result = await runPublish(ctx)

    expect(result.status).toBe('success')
    expect(invalidateMock).not.toHaveBeenCalled()
    expect(ctx.invalidatedCacheTags).toBeUndefined()
    expect(ctx.cachePurgeFailedTags).toEqual(['collection:c1', 'entry:e1'])

    const skipped = logMessages(warnSpy).find(
      (entry) => entry.message === 'cache_invalidation_skipped'
    )
    expect(skipped).toBeDefined()
    expect(skipped?.reason).toBe('missing_kv_binding')
    expect(skipped?.tagCount).toBe(2)
    expect(
      getMetric('command_cache_purge_unconfirmed_total', {
        reason: 'missing_kv_binding',
        command: 'publishNow',
      })
    ).toBe(1)
  })

  it('(E) transaction subs accumulate an earlier failed purge across a later successful sub', async () => {
    // Sub-level purges share the ctx: a success after a failure must not erase the
    // failure marker (the certification list itself keeps the pre-existing
    // last-write-wins behaviour, out of scope here).
    invalidateMock
      .mockRejectedValueOnce(new Error('rho-first-sub-failure'))
      .mockResolvedValueOnce({ invalidatedKeys: ['k'], failedKeys: [] })
    const ctx = makeCtx(true)

    // Two sequential commands on the SAME ctx object emulate the saga shape that
    // handleTransaction drives through executeSingleCommand (subs share ctx).
    const envelope = {
      type: 'publishNow' as const,
      payload: { entryId: 'e1' },
      actor: { userId: 'user1', source: 'admin' },
      timestamp: new Date().toISOString(),
    }
    const first = await runPublish(ctx)
    const second = await executeCommand(ctx, envelope)

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    // The failure marker from the first purge survives the second (confirmed) purge.
    expect(ctx.cachePurgeFailedTags).toEqual(['collection:c1', 'entry:e1'])
    expect(ctx.invalidatedCacheTags).toEqual(['collection:c1', 'entry:e1'])
  })
})
