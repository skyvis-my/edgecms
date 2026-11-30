import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const kvService = {
  getCurrentVersion: vi.fn(),
  getVersionedKey: vi.fn(),
  getSnapshot: vi.fn(),
  putSnapshot: vi.fn(),
}
const snapshotService = {
  generateListSnapshot: vi.fn(),
  generateEntrySnapshot: vi.fn(),
  generateCacheTags: vi.fn(),
  storeCacheTags: vi.fn(),
}
const publicRepository = {
  findCollectionBySlug: vi.fn(),
  findFirstVisibleEntryForCollection: vi.fn(),
}
const computeDynamicTTL = vi.fn()
const assetsService = {
  getPublicVariant: vi.fn(),
  resolvePublicVariant: vi.fn(),
}

vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/public/public.repository', () => ({ publicRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))
vi.mock('@/assets/assets.service', () => ({ assetsService }))

const { publicService } = await import(`../../public/public.service?bypass=${Date.now()}`)

const db = {} as Database
const kv = {} as KVNamespace

const field = (name: string, type: string) => ({
  name,
  type,
  required: false,
  localizable: false,
})

/** Declared fields, none of them relations: snapshot writes reach KV. */
const PLAIN_FIELDS = [field('title', 'text'), field('summary', 'text'), field('body', 'text')]
/** A collection whose relation fields make finalizeSnapshot answer no-store. */
const RELATION_FIELDS = [field('title', 'text'), field('author', 'relation'), field('tags', 'relation')]

function collectionRow(fields: unknown) {
  return {
    id: 'c1',
    slug: 'posts',
    singleton: false,
    defaultLocale: 'en',
    supportedLocales: ['en'],
    searchFields: null,
    fields,
  }
}

function putKey(): string {
  const first = (kvService.putSnapshot.mock.calls as unknown[][])[0]
  return first ? String(first[1]) : ''
}

async function entryKey(populateParam: string, fields: unknown = PLAIN_FIELDS): Promise<string> {
  vi.clearAllMocks()
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue(null)
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockReturnValue(['collection:c1'])
  snapshotService.generateEntrySnapshot.mockResolvedValue({
    collection: { id: 'c1', slug: 'posts' },
    entry: { id: 'e1', slug: 'my-post' },
  })
  publicRepository.findCollectionBySlug.mockResolvedValue(collectionRow(fields))

  await publicService.getCollectionEntry({
    db,
    kv,
    collectionSlug: 'posts',
    idOrSlug: 'e1',
    locale: 'en',
    populateParam,
    depth: 1,
    tenantId: 't1',
  })
  return putKey()
}

beforeEach(() => {
  vi.clearAllMocks()
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue(null)
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockReturnValue(['collection:c1'])
  snapshotService.generateEntrySnapshot.mockResolvedValue({
    collection: { id: 'c1', slug: 'posts' },
    entry: { id: 'e1', slug: 'my-post' },
  })
  publicRepository.findCollectionBySlug.mockResolvedValue(collectionRow(PLAIN_FIELDS))
})

describe('d4: populate tokens come from the collection, not the query string', () => {
  it('collapses an unknown populate name onto the no-populate snapshot key', async () => {
    const bare = await entryKey('')
    const ghost = await entryKey('ghostfield')

    expect(bare).not.toBe('')
    expect(bare).toContain(':entry:e1:none:1')
    expect(ghost).toBe(bare)
    expect(ghost).not.toContain('ghostfield')
  })

  it('mints exactly one KV key across many unknown populate spellings', async () => {
    const keys = new Set<string>()
    for (let i = 0; i < 20; i++) {
      keys.add(await entryKey(`minted${i}`))
    }
    expect(keys.size).toBe(1)
    expect([...keys][0]).toContain(':entry:e1:none:1')
  })

  it('gives one key to two orderings of the same declared list', async () => {
    const forward = await entryKey('summary,title')
    const backward = await entryKey('title,summary')
    expect(forward).toBe(backward)
    expect(forward).toContain(':entry:e1:summary,title:1')
  })

  it('keeps declared names and drops unknown ones before resolution', async () => {
    await entryKey('title,ghost,summary')
    const args = snapshotService.generateEntrySnapshot.mock.calls[0] as unknown[]
    const queryPattern = args[5] as { populate: string[]; depth: number }
    expect(queryPattern.populate).toEqual(['summary', 'title'])
    expect(queryPattern.depth).toBe(1)
    expect(putKey()).not.toContain('ghost')
  })

  it('leaves wildcard populate alone', async () => {
    const wildcard = await entryKey('*')
    const args = snapshotService.generateEntrySnapshot.mock.calls[0] as unknown[]
    expect((args[5] as { populate: string[] }).populate).toEqual(['*'])
    expect(wildcard).toContain(':entry:e1:*:1')
  })

  it('cannot inject key segments through a populate name', async () => {
    const bare = await entryKey('')
    const injected = await entryKey('title:e1:none:1')

    expect(injected.split(':').length).toBe(bare.split(':').length)
    expect(injected).not.toContain('title:e1')
  })

  it('refuses non-identifier names even when the row carries no field metadata', async () => {
    // `collections.fields` is NOT NULL in the schema, so production rows always
    // declare their fields; this pins the syntax gate that still bounds a key
    // when a caller hands us a row built without metadata.
    const bare = await entryKey('', undefined)
    const injected = await entryKey('a:b', undefined)
    expect(injected).toBe(bare)
  })
})

describe('d4: list snapshot keys follow the filter set, not its spelling', () => {
  async function listKey(
    filters: Array<{ field: string; operator: string; value: string | string[] }>,
    sort: Array<{ field: string; order: 'asc' | 'desc' }> = []
  ): Promise<string> {
    vi.clearAllMocks()
    kvService.getCurrentVersion.mockResolvedValue(1)
    kvService.getVersionedKey.mockImplementation(
      (baseKey: string, version: number, scope?: string) =>
        scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
    )
    kvService.getSnapshot.mockResolvedValue(null)
    computeDynamicTTL.mockResolvedValue(3600)
    snapshotService.generateCacheTags.mockReturnValue(['collection:c1'])
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })
    publicRepository.findCollectionBySlug.mockResolvedValue(collectionRow(PLAIN_FIELDS))

    await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: 't1',
      filters,
      sort,
    })
    return putKey()
  }

  const eq = (field: string, value: string) => ({ field, operator: 'eq', value })

  it('never serves one filter set the snapshot of another that hashed alike', async () => {
    // Under the previous 31-multiplier fold both of these folded to the suffix
    // qj9miu8, so the second request was answered from the first request's
    // snapshot — a collection-scoped wrong-result / cross-read disclosure.
    const aa = await listKey([eq('data.title', 'Aa')])
    const bb = await listKey([eq('data.title', 'BB')])
    expect(aa).not.toBe(bb)
    // Segment grammar is preserved (revision suffix still last), so the key
    // parsers in cache/ keep working: only the suffix value changed shape.
    expect(aa).toMatch(/:list:1:20:q[0-9a-f]{16}:delivery2$/)

    // The tag-row key keeps the `{scope}:snapshot:{slug}:{locale}:` prefix that
    // parseSnapshotKey (cache/invalidation.service.ts) and deriveTenantScope
    // (cache/snapshot.service.ts) split on: only the hashed suffix changed shape.
    const storeArgs = (snapshotService.storeCacheTags.mock.calls as unknown[][])[0]
    expect(storeArgs).toBeDefined()
    expect(String(storeArgs?.[1]).startsWith('t1:snapshot:posts:en:list:1:20:')).toBe(true)
  })

  it('collapses reordered and duplicated conditions onto one key', async () => {
    const forward = await listKey([eq('data.a', '1'), eq('data.b', '2')])
    const backward = await listKey([eq('data.b', '2'), eq('data.a', '1')])
    const duplicated = await listKey([eq('data.a', '1'), eq('data.a', '1'), eq('data.b', '2')])
    expect(forward).toBe(backward)
    expect(forward).toBe(duplicated)
  })

  it('keeps distinct sort orders on distinct keys', async () => {
    const byTitle = await listKey([], [{ field: 'slug', order: 'asc' }])
    const byDate = await listKey([], [{ field: 'createdAt', order: 'desc' }])
    expect(byTitle).not.toBe(byDate)
  })
})

describe('d4: uncacheable-populate guard is unchanged', () => {
  it('still answers no-store for unknown populate on a relation collection', async () => {
    publicRepository.findCollectionBySlug.mockResolvedValue(collectionRow(RELATION_FIELDS))

    const result = await publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: 'posts',
      idOrSlug: 'e1',
      locale: 'en',
      populateParam: 'ghostfield',
      depth: 1,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.cache.noStore).toBe(true)
    expect(kvService.putSnapshot).not.toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).not.toHaveBeenCalled()
  })

  it('still answers no-store for a declared relation populate', async () => {
    publicRepository.findCollectionBySlug.mockResolvedValue(collectionRow(RELATION_FIELDS))

    const result = await publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: 'posts',
      idOrSlug: 'e1',
      locale: 'en',
      populateParam: 'author',
      depth: 1,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.cache.noStore).toBe(true)
    expect(snapshotService.generateEntrySnapshot).toHaveBeenCalledWith(
      db,
      'posts',
      'e1',
      'en',
      't1',
      { populate: ['author'], depth: 1 },
      expect.objectContaining({ id: 'c1' })
    )
  })

  it('keeps the no-populate KV hit free of any collection D1 read', async () => {
    kvService.getSnapshot.mockResolvedValue({ entry: { id: 'e1' } })

    const result = await publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: 'posts',
      idOrSlug: 'e1',
      locale: 'en',
      populateParam: '',
      depth: 1,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    expect(publicRepository.findCollectionBySlug).not.toHaveBeenCalled()
    expect(kvService.putSnapshot).not.toHaveBeenCalled()
  })
})
