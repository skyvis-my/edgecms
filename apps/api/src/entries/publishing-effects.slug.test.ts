/**
 * DEFECT 3 regression: collection-slug resolution for revalidation metadata.
 *
 * `collectionsRepository.findById` is fail-closed — it throws when the tenant
 * scope is falsy instead of silently reading the 'global' scope. The webhook
 * block used to call it with a possibly-missing `tenantId` and swallow the
 * error in an empty `catch`, which (a) made "no tenant scope" and "collection
 * row missing" indistinguishable in the logs and (b) left no trace at all.
 *
 * `collectionsRepository` and the database are REAL here (apps/api/test-utils/
 * real-d1.ts, migrations applied): the isolation assertions run against actual
 * rows in SQLite, so "did the lookup widen to the global scope?" is answered by
 * the data, not by a spy. Only unrelated side-effect collaborators (event bus,
 * change log, cache) are stubbed so this file can observe the emitted payload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/cache/invalidation.service', () => ({
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))
vi.mock('@/cache/cdn-purge.service', () => ({
  cdnPurgeService: {
    purgeCloudflareCacheTags: vi.fn().mockResolvedValue({ success: true, tagsPurged: [] }),
    dispatchFrontendRevalidation: vi.fn().mockResolvedValue(undefined),
  },
}))
vi.mock('@/webhooks/event-bus', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/commands/deferred-work', () => ({
  scheduleDeferredWork: vi.fn((_source: unknown, promise: Promise<unknown>) => {
    void promise
  }),
}))
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn().mockResolvedValue(true),
    removeEntryVectors: vi.fn().mockResolvedValue(undefined),
  },
}))

import { createDb, type Database } from '@/database/db'
import { collections } from '@/database/schema'
import { logger } from '@/observability/logger'
import { eventBus } from '@/webhooks/event-bus'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { runPublishingEffects } from './publishing-effects'

const NOW = '2026-01-01T00:00:00.000Z'
const TENANT = 't1'

let harness: RealD1Harness
let db: Database
/** Captured logger.warn calls (message + fields), re-armed in beforeEach. */
let warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
const emit = eventBus.emit as unknown as ReturnType<typeof vi.fn>

async function seedCollection(id: string, tenantId: string, slug: string) {
  await db.insert(collections).values({
    id,
    tenantId,
    name: slug,
    slug,
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
}

/** Collection rows as actually stored (real SQLite read-back). */
async function collectionRows() {
  return db
    .select({ id: collections.id, tenantId: collections.tenantId, slug: collections.slug })
    .from(collections)
}

function emittedRevalidate() {
  const calls = emit.mock.calls as unknown as Array<[string, unknown]>
  const last = calls[calls.length - 1]
  return (
    last?.[1] as {
      metadata?: { revalidate?: { paths: string[]; collectionSlug?: string } }
    }
  )?.metadata?.revalidate
}

function warnMessages() {
  return warnings.map((entry) => entry.message)
}

function warnDetail(message: string) {
  return warnings.find((entry) => entry.message === message)?.fields
}

async function run(input: { collectionId: string; tenantId?: string; collectionSlug?: string }) {
  const row = {
    id: 'e1',
    collectionId: input.collectionId,
    slug: 'hello',
    status: 'published',
    data: { title: 't' },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: input.tenantId ?? null,
  }
  await runPublishingEffects({
    db,
    effects: { env: undefined, kv: undefined, userId: 'u1' },
    action: 'update',
    entryId: 'e1',
    collectionId: input.collectionId,
    collectionSlug: input.collectionSlug,
    before: row as never,
    after: row as never,
    tenantId: input.tenantId,
  })
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  // Re-arm the spy every test: `vi.restoreAllMocks()` in afterEach uninstalls it,
  // so a spy installed once would silently record nothing from test two onward.
  warnings = []
  vi.spyOn(logger, 'warn').mockImplementation((message: string, fields?: Record<string, unknown>) => {
    warnings.push({ message, fields: fields ?? {} })
  })
  emit.mockClear()
  await seedCollection('c1', TENANT, 'posts')
  await seedCollection('cg', 'global', 'global-leak')
})

afterEach(() => {
  harness?.close()
  vi.restoreAllMocks()
})

describe('collection slug resolution for revalidation (real D1)', () => {
  it('tenant-scoped path still resolves the tenant collection slug unchanged', async () => {
    await run({ collectionId: 'c1', tenantId: TENANT })

    const revalidate = emittedRevalidate()
    expect(revalidate?.collectionSlug).toBe('posts')
    expect(revalidate?.paths).toEqual(['/posts/hello', '/posts'])
    // Nothing went wrong, so the failure-path logs stay silent.
    expect(warnMessages().filter((m) => m.startsWith('rest_revalidation_'))).toEqual([])
  })

  it('a caller-supplied slug short-circuits the lookup', async () => {
    await run({ collectionId: 'c1', tenantId: TENANT, collectionSlug: 'cached' })
    expect(emittedRevalidate()?.paths).toEqual(['/cached/hello', '/cached'])
    expect(warnMessages().filter((m) => m.startsWith('rest_revalidation_'))).toEqual([])
  })

  it('a global-scope collection stays readable when the caller asks for that scope', async () => {
    // Control for the isolation test below: `cg` is genuinely reachable, so the
    // next test's miss is caused by scope handling, not by a broken query.
    await run({ collectionId: 'cg', tenantId: 'global' })
    expect(emittedRevalidate()?.collectionSlug).toBe('global-leak')
    expect(emittedRevalidate()?.paths).toEqual(['/global-leak/hello', '/global-leak'])
  })

  it('missing tenant scope is reported as a scope problem and never widened to global', async () => {
    const before = await collectionRows()

    // `cg` exists — in the global scope. A caller with no tenant scope must not
    // have its slug invented, because publishing /global-leak/... to the
    // frontend would leak another scope's path.
    await expect(run({ collectionId: 'cg' })).resolves.toBeUndefined()

    expect(emit).toHaveBeenCalledTimes(1)
    const revalidate = emittedRevalidate()
    expect(revalidate?.collectionSlug).toBeUndefined()
    expect(revalidate?.paths).toEqual(['/hello'])
    // The read was scoped-or-skipped only; nothing was rewritten either.
    expect(await collectionRows()).toEqual(before)

    expect(warnMessages()).toContain('rest_revalidation_scope_missing')
    expect(warnMessages()).not.toContain('rest_revalidation_collection_missing')
    const detail = warnDetail('rest_revalidation_scope_missing')
    expect(detail?.collectionId).toBe('cg')
    expect(String(detail?.reason)).toMatch(/global/i)
  })

  it('collection genuinely absent for the tenant is reported as missing, not as a scope error', async () => {
    await run({ collectionId: 'c-missing', tenantId: TENANT })

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emittedRevalidate()?.collectionSlug).toBeUndefined()
    expect(emittedRevalidate()?.paths).toEqual(['/hello'])
    expect(warnMessages()).toContain('rest_revalidation_collection_missing')
    expect(warnMessages()).not.toContain('rest_revalidation_scope_missing')
    const detail = warnDetail('rest_revalidation_collection_missing')
    expect(detail?.tenantId).toBe(TENANT)
    expect(detail?.collectionId).toBe('c-missing')
  })

  it('a blank tenant string is treated as no scope', async () => {
    await run({ collectionId: 'c1', tenantId: '   ' })
    expect(warnMessages()).toContain('rest_revalidation_scope_missing')
    expect(warnMessages()).not.toContain('rest_revalidation_collection_missing')
    expect(emittedRevalidate()?.collectionSlug).toBeUndefined()
    expect(emittedRevalidate()?.paths).toEqual(['/hello'])
  })

  it('an unexpected lookup failure is logged with its reason and never fails the write', async () => {
    // Closing the harness makes the real SELECT fail: that is what a transient
    // D1 error looks like from this code path.
    harness.close()
    await expect(
      runPublishingEffects({
        db,
        effects: { env: undefined, kv: undefined, userId: 'u1' },
        action: 'update',
        entryId: 'e1',
        collectionId: 'c1',
        before: undefined,
        after: { id: 'e1', collectionId: 'c1', slug: 'hello', status: 'published' } as never,
        tenantId: TENANT,
      })
    ).resolves.toBeUndefined()

    expect(warnMessages()).toContain('rest_revalidation_collection_lookup_failed')
    expect(String(warnDetail('rest_revalidation_collection_lookup_failed')?.error)).toContain(
      'collections'
    )
    // Emission still proceeds: slug resolution is best-effort.
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emittedRevalidate()?.collectionSlug).toBeUndefined()
  })
})
