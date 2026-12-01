import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('./collections.repository', () => ({
  collectionsRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    findSlugsByPrefix: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
  },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('./schema-snapshots.repository', () => ({
  schemaSnapshotsRepository: {
    findLatestSnapshot: vi.fn().mockResolvedValue(undefined),
    createSnapshot: vi.fn().mockResolvedValue(undefined),
  },
}))
vi.mock('@/graphql/graphql-schema.builder', () => ({ clearGraphQLSchemaCache: vi.fn() }))
vi.mock('@/cache/invalidation.service', () => ({
  destroyCollectionCache: vi.fn().mockResolvedValue({
    invalidatedKeys: [],
    tagRowsRemoved: 0,
    cdnPurge: 'not_attempted',
  }),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: ['acme:snapshot:posts:en:list'] }),
}))
vi.mock('@/cache/cdn-purge.service', () => ({
  cdnPurgeService: {
    purgeCloudflareCacheTags: vi.fn().mockResolvedValue({
      success: true,
      outcome: 'purged',
      skipped: false,
      tagsPurged: [],
      tagsRequested: 0,
      requests: 1,
    }),
  },
}))

const { collectionsService } = await import(`./collections.service?bypass=${Date.now()}`)
const { invalidateByTags, destroyCollectionCache } = await import('@/cache/invalidation.service')
const { cdnPurgeService } = await import('@/cache/cdn-purge.service')
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { getMetric } from '@/observability/metrics'
import { collectionsRepository } from './collections.repository'

const repo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const bump = invalidateByTags as unknown as ReturnType<typeof vi.fn>
const purge = cdnPurgeService.purgeCloudflareCacheTags as unknown as ReturnType<typeof vi.fn>
const destroy = destroyCollectionCache as unknown as ReturnType<typeof vi.fn>

const db = {} as Database
const kv = { __mock: true } as unknown as KVNamespace
const env = { CF_API_TOKEN: 't', CLOUDFLARE_ZONE_ID: 'z' } as unknown as Partial<Env>
const ctx = { kv, env }

const textField = { name: 'title', type: 'text', required: false, localizable: false }

/** Parse the single JSON line a structured logger call emitted. */
function loggedCalls(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls
    .map((call: unknown[]) => {
      try {
        return JSON.parse(String(call[0])) as Record<string, unknown>
      } catch {
        return null
      }
    })
    .filter((entry): entry is Record<string, unknown> => typeof entry?.message === 'string')
}

function purgeTags(): string[] {
  const call = purge.mock.calls[0]
  return (call?.[1] as string[]) ?? []
}

describe('collectionsService.update cache invalidation', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    repo.findAll!.mockResolvedValue([])
    repo.findSlugsByPrefix!.mockResolvedValue([])
    repo.create!.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => ({
      id: 'c1',
      ...data,
    }))
    repo.findById!.mockResolvedValue({
      id: 'c1',
      tenantId: 't1',
      name: 'Posts',
      slug: 'posts',
      singleton: false,
      fields: [textField],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      description: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    repo.update!.mockImplementation(
      async (_db: unknown, _id: string, data: Record<string, unknown>) => ({
        id: 'c1',
        tenantId: 't1',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [textField],
        defaultLocale: 'en',
        supportedLocales: ['en'],
        description: null,
        ...data,
      })
    )
    bump.mockResolvedValue({ invalidatedKeys: ['acme:snapshot:posts:en:list'] })
    purge.mockResolvedValue({
      success: true,
      outcome: 'purged',
      skipped: false,
      tagsPurged: [],
      tagsRequested: 0,
      requests: 1,
    })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('bumps the snapshot version counter and purges the edge on a rename', async () => {
    const result = await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1', ctx)

    expect(result.success).toBe(true)
    // KV leg: the mirror tag every snapshot is indexed under (collection ID, not slug).
    expect(bump).toHaveBeenCalledTimes(1)
    expect(bump).toHaveBeenCalledWith(db, kv, ['collection:c1'], { tenantScope: 't1' })
    // CDN leg: both the mirror tag and the slug form the response Cache-Tag carried.
    expect(purge).toHaveBeenCalledTimes(1)
    expect(purgeTags()).toContain('collection:c1')
    expect(purgeTags()).toContain('collection:posts')
    // `locale:*` is zone-wide — purging it would evict other collections' hot content.
    expect(purgeTags().some((tag) => tag.startsWith('locale:'))).toBe(false)
  })

  it('purges BOTH the old and the new slug tag when the slug changes', async () => {
    // `UpdateCollectionInput` carries no slug, but update() spreads input into the
    // repository write, so an off-contract caller can still move the slug. The
    // old URL's edge copy must not survive it.
    repo.update!.mockImplementation(
      async (_db: unknown, _id: string, data: Record<string, unknown>) => ({
        id: 'c1',
        tenantId: 't1',
        name: 'Posts',
        slug: 'blog',
        fields: [textField],
        defaultLocale: 'en',
        supportedLocales: ['en'],
        ...data,
      })
    )

    const result = await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1', ctx)

    expect(result.success).toBe(true)
    expect(purge).toHaveBeenCalledTimes(1)
    expect(purgeTags()).toContain('collection:posts')
    expect(purgeTags()).toContain('collection:blog')
    expect(purgeTags()).toContain('collection:c1')
    // A single mirror-tag bump already covers every pre-rename slug/locale key.
    expect(bump).toHaveBeenCalledTimes(1)
    expect(bump).toHaveBeenCalledWith(db, kv, ['collection:c1'], { tenantScope: 't1' })
  })

  it('purges only one slug tag when the slug is unchanged (no duplicate work)', async () => {
    await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1', ctx)

    const slugTags = purgeTags().filter((tag) => tag === 'collection:posts')
    expect(slugTags).toHaveLength(1)
    expect(purgeTags()).toHaveLength(2)
  })

  it('runs the same invalidation for structural changes (fields / locales)', async () => {
    await collectionsService.update(
      db,
      'c1',
      {
        fields: [
          { name: 'title', type: 'text', required: true, localizable: true },
          { name: 'body', type: 'richtext', required: false, localizable: false },
        ],
        defaultLocale: 'en',
        supportedLocales: ['en', 'fr'],
      },
      't1',
      ctx
    )

    expect(bump).toHaveBeenCalledTimes(1)
    expect(bump).toHaveBeenCalledWith(db, kv, ['collection:c1'], { tenantScope: 't1' })
    expect(purge).toHaveBeenCalledTimes(1)
  })

  it('still invalidates exactly once for a cosmetic update — one bump, one purge', async () => {
    // Choice: invalidation is unconditional on a successful update. `name` is
    // embedded in every stored snapshot, and gating per-field would turn any
    // field left out of the allowlist into a new stale-cache bug.
    await collectionsService.update(db, 'c1', { icon: 'star' }, 't1', ctx)

    expect(bump).toHaveBeenCalledTimes(1)
    expect(purge).toHaveBeenCalledTimes(1)
  })

  it('reports loudly and skips the KV leg when no binding was supplied', async () => {
    const result = await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1')

    expect(result.success).toBe(true)
    expect(bump).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
    expect(
      loggedCalls(warnSpy).some(
        (entry) =>
          entry.message === 'collection_cache_invalidate_skipped' &&
          entry.reason === 'missing_kv_binding'
      )
    ).toBe(true)
    expect(
      getMetric('collection_cache_invalidate_skipped_total', { reason: 'missing_kv_binding' })
    ).toBeGreaterThan(0)
  })

  it('never fails a committed update when invalidation and purge both throw', async () => {
    bump.mockRejectedValue(new Error('d1 unavailable'))
    purge.mockRejectedValue(new Error('cf api down'))

    const result = await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1', ctx)

    expect(result).toMatchObject({ success: true, data: { name: 'Renamed' } })
    const errors = loggedCalls(errorSpy).map((entry) => entry.message)
    expect(errors).toContain('collection_cache_invalidate_failed')
    expect(errors).toContain('cdn_purge_error')
    // Both legs run independently: a KV failure must not also skip the edge purge.
    expect(bump).toHaveBeenCalledTimes(1)
    expect(purge).toHaveBeenCalledTimes(1)
  })

  it('still succeeds when the purge reports it was skipped, and says so', async () => {
    purge.mockResolvedValue({
      success: false,
      outcome: 'skipped',
      skipped: true,
      reason: 'missing_cf_api_token',
      tagsPurged: [],
      tagsRequested: 2,
      requests: 0,
    })

    const result = await collectionsService.update(db, 'c1', { name: 'Renamed' }, 't1', ctx)

    expect(result.success).toBe(true)
    expect(
      loggedCalls(warnSpy).some(
        (entry) => entry.message === 'cdn_purge_skipped' && entry.path === 'collection_update'
      )
    ).toBe(true)
  })

  it('does not invalidate when the row was not found', async () => {
    repo.findById!.mockResolvedValue(undefined)

    const result = await collectionsService.update(db, 'gone', { name: 'X' }, 't1', ctx)

    expect(result.success).toBe(false)
    expect(bump).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
  })

  it('does not invalidate when the row update loses the race', async () => {
    repo.update!.mockResolvedValue(undefined)

    const result = await collectionsService.update(db, 'c1', { name: 'X' }, 't1', ctx)

    expect(result.success).toBe(false)
    expect(bump).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
  })

  it('create() gains no invalidation call (nothing is cached yet)', async () => {
    const result = await collectionsService.create(
      db,
      { name: 'Articles', fields: [textField] },
      't1'
    )

    expect(result.success).toBe(true)
    expect(bump).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
    expect(destroy).not.toHaveBeenCalled()
  })

  it('deleteById() keeps using the destroy teardown, not the churn path', async () => {
    repo.deleteById!.mockResolvedValue(true)

    const result = await collectionsService.deleteById(db, 'c1', 't1', ctx)

    expect(result.success).toBe(true)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(destroy).toHaveBeenCalledWith(
      expect.objectContaining({ collectionId: 'c1', collectionSlug: 'posts', kv, env })
    )
    expect(bump).not.toHaveBeenCalled()
    expect(purge).not.toHaveBeenCalled()
  })
})
