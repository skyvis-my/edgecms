import { describe, expect, it } from 'bun:test'

/**
 * DEFECT 1 — the KV version counter must be monotonic.
 *
 * Two module instances of kv.service model two Cloudflare isolates: each has
 * its own module-level 10s version L1 (that is exactly what a cold/warm Worker
 * isolate is), while both share one fake KV namespace with real compare-and-swap
 * semantics (CAS token per write, mismatch throws `cause.reason =
 * 'notCompatible'`).
 *
 * The bug being pinned: an isolate whose L1 still holds v5 would `put(5 + 1)`
 * on top of a KV that already reached v7, resurrecting the invalidated `v6:`
 * snapshot keys and serving stale content indefinitely after a publish.
 */
const stamp = Date.now()
const isolateA = (await import(`./kv.service?iso=a&bypass=${stamp}`)).kvService
const isolateB = (await import(`./kv.service?iso=b&bypass=${stamp + 1}`)).kvService
// Plain (unbusted) specifier: must be the SAME metrics instance kv.service uses.
const { getMetric } = await import('@/observability/metrics')

const VERSION_KEY = 'version:articles:en'
const TENANT_VERSION_KEY = 'acme:version:articles:en'

type StoredRecord = { value: string; cas: number }

interface FakeKv {
  binding: KVNamespace
  rawPut: (key: string, value: string, options?: { cas?: string | number }) => Promise<void>
  store: Map<string, StoredRecord>
  writes: number[]
  seed: (key: string, value: string) => void
  /** Simulate a peer write that bypasses both test isolates. */
  peerWrite: (key: string, value: string) => void
}

function createCasKv(options?: { withMetadata?: boolean }): FakeKv {
  const store = new Map<string, StoredRecord>()
  const writes: number[] = []
  let casCounter = 0

  const put = async (key: string, value: string, opts?: { cas?: string | number }) => {
    const current = store.get(key)
    if (opts && opts.cas !== undefined) {
      const actual = current?.cas ?? 0
      if (Number(opts.cas) !== actual) {
        const err = new Error('KV put rejected: compare-and-swap mismatch') as Error & {
          cause: { reason: string }
        }
        err.cause = { reason: 'notCompatible' }
        throw err
      }
    }
    casCounter += 1
    store.set(key, { value, cas: casCounter })
    writes.push(Number(value))
  }

  const get = async (key: string) => store.get(key)?.value ?? null

  const binding: Record<string, unknown> = {
    get,
    put,
    delete: async (key: string) => {
      store.delete(key)
    },
    list: async () => ({ keys: [], list_complete: true, cursor: '' }),
  }

  if (options?.withMetadata !== false) {
    binding['getWithMetadata'] = async (key: string) => {
      const record = store.get(key)
      if (!record) return { value: null, metadata: null, metadatas: null }
      return { value: record.value, metadata: null, metadatas: { cas: record.cas } }
    }
  }

  return {
    binding: binding as unknown as KVNamespace,
    rawPut: put,
    store,
    writes,
    seed: (key, value) => {
      casCounter += 1
      store.set(key, { value, cas: casCounter })
    },
    peerWrite: (key, value) => {
      casCounter += 1
      store.set(key, { value, cas: casCounter })
      writes.push(Number(value))
    },
  }
}

function storedValue(kv: FakeKv, key = VERSION_KEY): number {
  const raw = kv.store.get(key)?.value
  return raw ? Number.parseInt(raw, 10) : Number.NaN
}

describe('kvService incrementVersion monotonicity (DEFECT 1)', () => {
  it('a stale-L1 isolate cannot regress the counter after peer publishes', async () => {
    const kv = createCasKv()
    isolateA.__resetInMemorySnapshotCacheForTests()
    isolateB.__resetInMemorySnapshotCacheForTests()
    kv.seed(VERSION_KEY, '5')

    // Isolate A warms its 10s L1 at v5 (this is the stale observation).
    expect(await isolateA.getCurrentVersion(kv.binding, 'articles', 'en')).toBe(5)

    // Peers publish twice: KV moves 5 -> 6 -> 7 while A still caches 5.
    expect(await isolateB.incrementVersion(kv.binding, 'articles', 'en')).toBe(6)
    expect(await isolateB.incrementVersion(kv.binding, 'articles', 'en')).toBe(7)

    // A publishes with a stale L1: it must bump above 7, never write 6.
    const bumped = await isolateA.incrementVersion(kv.binding, 'articles', 'en')
    expect(bumped).toBe(8)
    expect(storedValue(kv)).toBe(8)
    expect(kv.writes).toEqual([6, 7, 8])
    // The stale value must not be re-cached either.
    expect(await isolateA.getCurrentVersion(kv.binding, 'articles', 'en')).toBe(8)
  })

  it('retries on a CAS conflict instead of blindly overwriting a peer write', async () => {
    const kv = createCasKv()
    isolateA.__resetInMemorySnapshotCacheForTests()
    isolateB.__resetInMemorySnapshotCacheForTests()
    kv.seed(VERSION_KEY, '7')

    // Race the write: a peer commits between A's read and A's put, so A's CAS
    // token is stale and must be re-acquired (re-read) rather than skipped.
    const rawPut = kv.rawPut
    let injected = false
    const racyBinding = {
      ...kv.binding,
      put: async (key: string, value: string, opts?: { cas?: string | number }) => {
        if (!injected && opts?.cas !== undefined) {
          injected = true
          kv.peerWrite(key, '9') // peer jumps 7 -> 9 after A read 7
        }
        return rawPut(key, value, opts)
      },
    } as unknown as KVNamespace

    const next = await isolateA.incrementVersion(racyBinding, 'articles', 'en')

    expect(injected).toBe(true)
    expect(next).toBeGreaterThan(9)
    expect(storedValue(kv)).toBe(next)
    // Persisted sequence never decreases.
    for (let i = 1; i < kv.writes.length; i++) {
      expect(kv.writes[i] ?? Number.NaN).toBeGreaterThan(kv.writes[i - 1] ?? Number.NaN)
    }
    expect(getMetric('cache_version_increment_retries_total', { reason: 'cas_conflict' })).toBeGreaterThan(0)
  })

  it('interleaved reads and increments across two isolates never decrease the counter', async () => {
    const kv = createCasKv()
    isolateA.__resetInMemorySnapshotCacheForTests()
    isolateB.__resetInMemorySnapshotCacheForTests()
    kv.seed(VERSION_KEY, '1')

    const returned: number[] = []
    for (let round = 0; round < 25; round++) {
      // Both isolates keep serving reads from their (possibly stale) L1.
      const seenA = await isolateA.getCurrentVersion(kv.binding, 'articles', 'en')
      const seenB = await isolateB.getCurrentVersion(kv.binding, 'articles', 'en')
      returned.push(seenA, seenB)

      const first = round % 2 === 0 ? isolateA : isolateB
      const second = round % 2 === 0 ? isolateB : isolateA
      returned.push(
        await first.incrementVersion(kv.binding, 'articles', 'en'),
        await second.incrementVersion(kv.binding, 'articles', 'en')
      )

      // Every persisted KV write is strictly greater than its predecessor.
      for (let i = 1; i < kv.writes.length; i++) {
        expect(kv.writes[i] ?? Number.NaN).toBeGreaterThan(kv.writes[i - 1] ?? Number.NaN)
      }
      expect(storedValue(kv)).toBe(kv.writes[kv.writes.length - 1] ?? Number.NaN)
    }

    // 25 rounds x (2 reads + 2 increments) = 100 observations, final counter 51.
    expect(storedValue(kv)).toBe(51)
    expect(kv.writes.length).toBe(50)
    expect(Math.max(...returned)).toBe(51)
    // Nothing returned by the API is above the persisted counter (no phantom versions).
    for (const value of returned) {
      expect(value).toBeLessThanOrEqual(51)
      expect(value).toBeGreaterThanOrEqual(1)
    }
  })

  it('falls back to a monotonic plain put when the binding has no CAS support', async () => {
    const kv = createCasKv({ withMetadata: false })
    const isolate = (await import(`./kv.service?iso=nocas&bypass=${Date.now()}`)).kvService
    isolate.__resetInMemorySnapshotCacheForTests()
    kv.seed(VERSION_KEY, '7')

    expect(await isolate.getCurrentVersion(kv.binding, 'articles', 'en')).toBe(7)
    expect(await isolate.incrementVersion(kv.binding, 'articles', 'en')).toBe(8)
    expect(storedValue(kv)).toBe(8)
    // A second bump still climbs (no reset to 1 from the missing metadata read).
    expect(await isolate.incrementVersion(kv.binding, 'articles', 'en')).toBe(9)
    expect(kv.writes).toEqual([8, 9])
  })

  it('never writes a value below the isolate high-water even for a null-object getWithMetadata', async () => {
    const isolate = (await import(`./kv.service?iso=nullobj&bypass=${Date.now()}`)).kvService
    isolate.__resetInMemorySnapshotCacheForTests()
    const store = new Map<string, string>([[VERSION_KEY, '12']])
    const writes: number[] = []
    const nullObjectKv = {
      get: async (key: string) => store.get(key) ?? null,
      // test-utils/mock-env.ts shape: always answers null value + null metadata.
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async (key: string, value: string) => {
        store.set(key, value)
        writes.push(Number(value))
      },
    } as unknown as KVNamespace

    // Without the get() fallback this read would collapse to version 1.
    expect(await isolate.getCurrentVersion(nullObjectKv, 'articles', 'en')).toBe(12)
    expect(await isolate.incrementVersion(nullObjectKv, 'articles', 'en')).toBe(13)
    expect(writes).toEqual([13])
    expect(isolate.__getVersionHighWaterForTests('articles', 'en')).toBe(13)
  })

  it('keeps tenant-scoped counters independent and monotonic', async () => {
    const kv = createCasKv()
    isolateA.__resetInMemorySnapshotCacheForTests()
    isolateB.__resetInMemorySnapshotCacheForTests()
    kv.seed(VERSION_KEY, '4')
    kv.seed(TENANT_VERSION_KEY, '40')

    expect(await isolateA.incrementVersion(kv.binding, 'articles', 'en', 'acme')).toBe(41)
    expect(await isolateB.incrementVersion(kv.binding, 'articles', 'en')).toBe(5)
    expect(storedValue(kv, TENANT_VERSION_KEY)).toBe(41)
    expect(storedValue(kv, VERSION_KEY)).toBe(5)
    expect(await isolateA.getCurrentVersion(kv.binding, 'articles', 'en')).toBe(5)
    expect(await isolateA.getCurrentVersion(kv.binding, 'articles', 'en', 'acme')).toBe(41)
  })
})
