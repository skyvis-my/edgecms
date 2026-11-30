/**
 * Round-5 root landing Q9': a cache write must not be able to fail a public read.
 *
 * Two independent paths turned an optimization into an outage:
 *
 * 1. Cloudflare KV rejects keys longer than 512 bytes. The entry snapshot key embeds
 *    BOTH `collectionSlug` and `entryIdOrSlug`, each allowed up to
 *    PUBLIC_SLUG_MAX_LENGTH = 255 by public.controller.ts, so a legitimate (if
 *    unusual) long slug produces a key that `kv.put` refuses -- and
 *    public.service.ts:161 `await`s that write, so the reader gets a 500 for content
 *    that was already generated successfully.
 * 2. Any other KV failure (transient outage, rate limit) hits the same `await`.
 *
 * The fix is therefore in two layers: the KV layer refuses over-long keys without
 * calling the API (a miss, which is the correct semantics for a key that cannot
 * exist), and the public read path treats the snapshot write as best-effort while
 * keeping the D1 cache-tag write strict -- a snapshot stored without its tags would
 * survive an unpublish, which is a correctness problem, whereas a missing cache entry
 * is only a latency problem.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { kvService } from '@/cache/kv.service'
import { publicService } from '@/public/public.service'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-kvkey'
const PAST = '2001-02-03T04:05:06.000Z'
// Cloudflare KV's documented key ceiling, written as a literal so this file fails
// behaviourally rather than at import if the module constant moves.
const KV_API_KEY_LIMIT = 512
const LONG_KEY = 'k'.repeat(KV_API_KEY_LIMIT + 90)

let harness: RealD1Harness
let db: Database

function stubKv(handlers: {
  get?: (key: string) => Promise<string | null>
  put?: (key: string) => Promise<void>
}) {
  const calls: { op: 'get' | 'put'; key: string }[] = []
  const kv = {
    async get(key: string) {
      calls.push({ op: 'get', key })
      return handlers.get ? handlers.get(key) : null
    },
    async put(key: string) {
      calls.push({ op: 'put', key })
      if (handlers.put) return handlers.put(key)
    },
  } as unknown as KVNamespace
  return { kv, calls }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await harness.execute(
    `INSERT INTO collections
       (id, name, slug, singleton, fields, defaultLocale, supportedLocales, createdAt, updatedAt, tenantId)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      'col-kvkey',
      'kvpages',
      'kvpages',
      0,
      JSON.stringify([{ name: 'title', type: 'text', localizable: false }]),
      'en',
      JSON.stringify(['en']),
      PAST,
      PAST,
      TENANT,
    ]
  )
  await harness.execute(
    `INSERT INTO entries
       (id, collectionId, slug, status, data, version, createdAt, updatedAt, publish_at, unpublish_at, tenant_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      'e-live',
      'col-kvkey',
      'e-live',
      'published',
      JSON.stringify({ title: 'live' }),
      1,
      PAST,
      PAST,
      PAST,
      null,
      TENANT,
    ]
  )
})

afterEach(() => {
  harness.close()
})

describe('kv key length is enforced at the kv layer', () => {
  it('skips the write instead of sending an over-long key to the API', async () => {
    const { kv, calls } = stubKv({})
    await kvService.putSnapshot(kv, LONG_KEY, { ok: 1 }, 120)

    expect(calls.filter((c) => c.op === 'put')).toEqual([])
  })

  it('reads an over-long key as a miss rather than throwing', async () => {
    const { kv, calls } = stubKv({ get: async () => JSON.stringify({ ok: 1 }) })

    expect(await kvService.getSnapshot(kv, LONG_KEY)).toBeNull()
    expect(calls.filter((c) => c.op === 'get')).toEqual([])
  })

  it('still stores and retrieves keys inside the limit (no over-blocking)', async () => {
    const stored = new Map<string, string>()
    const { kv } = stubKv({
      get: async (key) => stored.get(key) ?? null,
      put: async (key) => {
        stored.set(key, '{"ok":1}')
      },
    })
    const key = 'tenant:snapshot:kvpages:en:list:1:20:none'

    await kvService.putSnapshot(kv, key, { ok: 1 }, 120)
    expect(stored.has(key)).toBe(true)
    expect(await kvService.getSnapshot(kv, key)).toEqual({ ok: 1 })
  })
})

describe('public reads survive a failed snapshot write', () => {
  it('returns the generated payload when the KV store rejects', async () => {
    const { kv } = stubKv({
      get: async () => null,
      put: async () => {
        throw new Error('KV key too long (limit is 512 bytes)')
      },
    })

    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'kvpages',
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: TENANT,
    })

    // Before this change the rejection propagated out of finalizeSnapshot's
    // Promise.all and the caller got a 500 for content that was already built.
    if (!result.success) {
      throw new Error(
        `expected a served snapshot, got failure ${JSON.stringify((result as { error?: unknown }).error)}`
      )
    }
    const rows = (result.data as { payload: { entries?: unknown[] } }).payload.entries
    expect(Array.isArray(rows) ? rows.length : 0).toBeGreaterThan(0)
  })
})
