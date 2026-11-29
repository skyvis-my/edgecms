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
const assetsService = { getPublicVariant: vi.fn(), resolvePublicVariant: vi.fn() }

vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/public/public.repository', () => ({ publicRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))
vi.mock('@/assets/assets.service', () => ({ assetsService }))

const { publicService, INFLIGHT_SNAPSHOT_REQUEST_CAP, getInflightSnapshotRequestCount } =
  await import(`./public.service?bypass=${Date.now()}`)

const db = {} as Database
const kv = {} as KVNamespace

let gate: { promise: Promise<unknown>; open: () => void } = createGate()

const SNAPSHOT = { collection: { id: 'c1', slug: 'posts' }, entries: [], total: 0 }

function createGate() {
  let open = () => {}
  const promise = new Promise<unknown>((resolve) => {
    open = () => resolve(SNAPSHOT)
  })
  return { promise, open }
}

beforeEach(() => {
  vi.clearAllMocks()
  gate = createGate()
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue(null)
  kvService.putSnapshot.mockResolvedValue(undefined)
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockImplementation((id: string, _e?: string, locale?: string) =>
    locale ? [`collection:${id}`, `locale:${locale}`] : [`collection:${id}`]
  )
  snapshotService.storeCacheTags.mockResolvedValue(undefined)
  publicRepository.findCollectionBySlug.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    singleton: false,
    searchFields: null,
  })
})

describe('publicService singleflight bound (DEFECT 5)', () => {
  it('still dedupes concurrent identical snapshot misses into one generation', async () => {
    snapshotService.generateListSnapshot.mockImplementation(() => gate.promise)

    const request = () =>
      publicService.getCollectionList({
        db,
        kv,
        collectionSlug: 'posts',
        locale: 'en',
        page: 7,
        perPage: 20,
        tenantId: 't1',
      })

    const pending = Promise.all([request(), request(), request(), request(), request()])
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(getInflightSnapshotRequestCount()).toBe(1)

    gate.open()
    const results = await pending

    expect(snapshotService.generateListSnapshot).toHaveBeenCalledTimes(1)
    expect(results.every((result) => result.success === true)).toBe(true)
    expect(getInflightSnapshotRequestCount()).toBe(0)
  })

  it('caps the in-flight map when a scanner floods distinct param combinations', async () => {
    snapshotService.generateListSnapshot.mockImplementation(() => gate.promise)

    const flood = Array.from({ length: INFLIGHT_SNAPSHOT_REQUEST_CAP * 4 }, (_, page) =>
      publicService.getCollectionList({
        db,
        kv,
        collectionSlug: 'posts',
        locale: 'en',
        page: page + 1,
        perPage: 20,
        tenantId: 't1',
      })
    )

    await new Promise((resolve) => setTimeout(resolve, 20))
    // Hard cap: distinct uncached keys can never grow the map past it.
    expect(getInflightSnapshotRequestCount()).toBeLessThanOrEqual(INFLIGHT_SNAPSHOT_REQUEST_CAP)
    expect(getInflightSnapshotRequestCount()).toBe(INFLIGHT_SNAPSHOT_REQUEST_CAP)

    gate.open()
    const results = await Promise.all(flood)

    expect(results.every((result) => result.success === true)).toBe(true)
    // Overflow failed OPEN to direct generation instead of queueing: everything
    // still produced a snapshot, and nothing is left pinned afterwards.
    expect(snapshotService.generateListSnapshot.mock.calls.length).toBeGreaterThan(
      INFLIGHT_SNAPSHOT_REQUEST_CAP
    )
    expect(getInflightSnapshotRequestCount()).toBe(0)
  })

  it('releases cap slots as generations settle so later requests dedupe again', async () => {
    snapshotService.generateListSnapshot.mockImplementation(() => gate.promise)

    const first = Array.from({ length: INFLIGHT_SNAPSHOT_REQUEST_CAP }, (_, index) =>
      publicService.getCollectionList({
        db,
        kv,
        collectionSlug: 'posts',
        locale: 'en',
        page: index + 1,
        perPage: 20,
        tenantId: 't1',
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getInflightSnapshotRequestCount()).toBe(INFLIGHT_SNAPSHOT_REQUEST_CAP)

    gate.open()
    await Promise.all(first)
    expect(getInflightSnapshotRequestCount()).toBe(0)

    const gateTwo = createGate()
    snapshotService.generateListSnapshot.mockImplementation(() => gateTwo.promise)
    const again = Promise.all([
      publicService.getCollectionList({
        db,
        kv,
        collectionSlug: 'posts',
        locale: 'en',
        page: 999,
        perPage: 20,
        tenantId: 't1',
      }),
      publicService.getCollectionList({
        db,
        kv,
        collectionSlug: 'posts',
        locale: 'en',
        page: 999,
        perPage: 20,
        tenantId: 't1',
      }),
    ])
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(getInflightSnapshotRequestCount()).toBe(1)
    gateTwo.open()
    await again
    expect(getInflightSnapshotRequestCount()).toBe(0)
  })
})
