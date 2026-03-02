# SonicJs-Inspired Optimizations Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Apply performance and code quality improvements to EdgeCMS inspired by SonicJs patterns — CORS caching, cache debug headers, cache warming, webhook init fix, code deduplication, and duplicate export fix.

**Architecture:** These are independent, incremental improvements. Each task is self-contained and can be committed separately. No new dependencies. No schema changes.

**Tech Stack:** ElysiaJS, Cloudflare Workers KV, Vitest

---

### Task 1: Fix duplicate export in schema/index.ts

**Files:**
- Modify: `apps/api/src/database/schema/index.ts:9`

**Step 1: Read the file**

Run: `cat -n apps/api/src/database/schema/index.ts`
Confirm line 9 is a duplicate of line 8: `export * from './assets.schema'`

**Step 2: Delete the duplicate line**

Remove line 9 (the second `export * from './assets.schema'`). Keep only one.

**Step 3: Run typecheck**

Run: `cd apps/api && bun run tsc --noEmit`
Expected: PASS (no type errors)

**Step 4: Commit**

```bash
git add apps/api/src/database/schema/index.ts
git commit -m "fix: remove duplicate assets.schema export"
```

---

### Task 2: Extract flattenLocaleFields into shared utility

**Files:**
- Create: `apps/api/src/shared/locale.ts`
- Create: `apps/api/src/shared/locale.test.ts`
- Modify: `apps/api/src/cache/snapshot.service.ts:60-82`
- Modify: `apps/api/src/entries/entries.service.ts:297-319`

**Step 1: Write the failing test**

Create `apps/api/src/shared/locale.test.ts`:

```typescript
import { describe, expect, it } from 'vitest'
import { flattenLocaleFields } from '@/shared/locale'

describe('flattenLocaleFields', () => {
  const fields = [
    { name: 'title', localizable: true },
    { name: 'slug', localizable: false },
  ]

  it('flattens localizable fields to requested locale', () => {
    const data = { title: { en: 'Hello', fr: 'Bonjour' }, slug: 'hello' }
    const result = flattenLocaleFields(data, fields, 'fr', 'en')
    expect(result).toEqual({ title: 'Bonjour', slug: 'hello' })
  })

  it('falls back to default locale when requested locale missing', () => {
    const data = { title: { en: 'Hello' }, slug: 'hello' }
    const result = flattenLocaleFields(data, fields, 'de', 'en')
    expect(result).toEqual({ title: 'Hello', slug: 'hello' })
  })

  it('returns null when neither locale exists', () => {
    const data = { title: { ja: 'Hi' }, slug: 'hello' }
    const result = flattenLocaleFields(data, fields, 'de', 'en')
    expect(result).toEqual({ title: null, slug: 'hello' })
  })

  it('passes through non-localizable fields unchanged', () => {
    const data = { title: { en: 'Hi' }, slug: 'test' }
    const result = flattenLocaleFields(data, fields, 'en', 'en')
    expect(result).toEqual({ title: 'Hi', slug: 'test' })
  })

  it('passes through array values without flattening', () => {
    const fields2 = [{ name: 'tags', localizable: true }]
    const data = { tags: ['a', 'b'] }
    const result = flattenLocaleFields(data, fields2, 'en', 'en')
    expect(result).toEqual({ tags: ['a', 'b'] })
  })

  it('passes through primitive localizable fields', () => {
    const data = { title: 'plain string', slug: 'test' }
    const result = flattenLocaleFields(data, fields, 'en', 'en')
    expect(result).toEqual({ title: 'plain string', slug: 'test' })
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bunx vitest run src/shared/locale.test.ts`
Expected: FAIL — module `@/shared/locale` not found

**Step 3: Create the shared utility**

Create `apps/api/src/shared/locale.ts`:

```typescript
/**
 * Flatten localizable fields in entry data to a single locale value.
 *
 * For localizable fields stored as `{ en: "Hello", fr: "Bonjour" }`,
 * extracts the value for the requested locale, falling back to the
 * default locale, then null.
 */
export function flattenLocaleFields(
  data: Record<string, unknown>,
  fields: Array<{ name: string; localizable: boolean }>,
  locale: string,
  defaultLocale: string
): Record<string, unknown> {
  const flattened: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    const fieldDef = fields.find((f) => f.name === key)
    if (
      fieldDef?.localizable &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const localeObj = value as Record<string, unknown>
      flattened[key] = localeObj[locale] ?? localeObj[defaultLocale] ?? null
    } else {
      flattened[key] = value
    }
  }
  return flattened
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bunx vitest run src/shared/locale.test.ts`
Expected: PASS

**Step 5: Replace inline copies with import**

In `apps/api/src/cache/snapshot.service.ts`:
- Remove the local `flattenLocaleFields` function (lines 60-82)
- Add import: `import { flattenLocaleFields } from '@/shared/locale'`

In `apps/api/src/entries/entries.service.ts`:
- Remove the local `flattenLocaleFields` function (lines 297-319)
- Add import: `import { flattenLocaleFields } from '@/shared/locale'`

**Step 6: Run existing tests**

Run: `cd apps/api && bunx vitest run src/cache/ src/entries/`
Expected: All existing cache and entries tests PASS

**Step 7: Commit**

```bash
git add apps/api/src/shared/locale.ts apps/api/src/shared/locale.test.ts \
  apps/api/src/cache/snapshot.service.ts apps/api/src/entries/entries.service.ts
git commit -m "refactor: extract flattenLocaleFields into shared utility"
```

---

### Task 3: Add cache debug headers to public API responses

**Files:**
- Modify: `apps/api/src/cache/kv.service.ts`
- Create: `apps/api/src/cache/cache-metadata.ts`
- Create: `apps/api/src/cache/cache-metadata.test.ts`
- Modify: `apps/api/src/public/public.service.ts`
- Modify: `apps/api/src/public/public.controller.ts`

**Context:** SonicJs exposes `X-Cache-Status` (HIT/MISS), `X-Cache-Source` (memory/kv/d1), `X-Cache-TTL`, and `X-Response-Time` on public API responses. EdgeCMS currently has no cache debug headers.

**Step 1: Write the failing test**

Create `apps/api/src/cache/cache-metadata.test.ts`:

```typescript
import { describe, expect, it } from 'vitest'
import { CacheMetadataTracker } from '@/cache/cache-metadata'

describe('CacheMetadataTracker', () => {
  it('starts with MISS status', () => {
    const tracker = new CacheMetadataTracker()
    expect(tracker.toHeaders()).toMatchObject({
      'X-Cache-Status': 'MISS',
      'X-Cache-Source': 'origin',
    })
  })

  it('records memory hit', () => {
    const tracker = new CacheMetadataTracker()
    tracker.recordHit('memory')
    const headers = tracker.toHeaders()
    expect(headers['X-Cache-Status']).toBe('HIT')
    expect(headers['X-Cache-Source']).toBe('memory')
  })

  it('records kv hit', () => {
    const tracker = new CacheMetadataTracker()
    tracker.recordHit('kv')
    const headers = tracker.toHeaders()
    expect(headers['X-Cache-Status']).toBe('HIT')
    expect(headers['X-Cache-Source']).toBe('kv')
  })

  it('includes response time', () => {
    const tracker = new CacheMetadataTracker()
    const headers = tracker.toHeaders()
    expect(headers['X-Response-Time']).toMatch(/^\d+ms$/)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bunx vitest run src/cache/cache-metadata.test.ts`
Expected: FAIL — module not found

**Step 3: Implement CacheMetadataTracker**

Create `apps/api/src/cache/cache-metadata.ts`:

```typescript
export type CacheSource = 'memory' | 'kv' | 'origin'

export class CacheMetadataTracker {
  private status: 'HIT' | 'MISS' = 'MISS'
  private source: CacheSource = 'origin'
  private readonly startMs = Date.now()

  recordHit(source: 'memory' | 'kv'): void {
    this.status = 'HIT'
    this.source = source
  }

  toHeaders(): Record<string, string> {
    return {
      'X-Cache-Status': this.status,
      'X-Cache-Source': this.source,
      'X-Response-Time': `${Date.now() - this.startMs}ms`,
    }
  }
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bunx vitest run src/cache/cache-metadata.test.ts`
Expected: PASS

**Step 5: Thread tracker through kvService.getSnapshot**

Modify `apps/api/src/cache/kv.service.ts`:

In `getSnapshot`, add an optional `tracker` parameter:

```typescript
import type { CacheMetadataTracker } from '@/cache/cache-metadata'

// In getSnapshot signature, add optional tracker:
async getSnapshot(
  kv: KVNamespace,
  key: string,
  tracker?: CacheMetadataTracker
): Promise<unknown | null> {
  const inMemoryValue = readMemorySnapshot(key)
  if (inMemoryValue !== null) {
    incrementMetric('cache_hits_total', { layer: 'memory' })
    tracker?.recordHit('memory')
    return inMemoryValue
  }
  incrementMetric('cache_misses_total', { layer: 'memory' })

  const value = await kv.get(key)
  if (!value) {
    incrementMetric('cache_misses_total', { layer: 'kv' })
    return null
  }
  incrementMetric('cache_hits_total', { layer: 'kv' })
  tracker?.recordHit('kv')
  // ... rest unchanged
}
```

**Step 6: Thread tracker through publicService**

Modify `apps/api/src/public/public.service.ts`:

Add `CacheMetadataTracker` import. In `PublicCacheMeta`, add `debugHeaders`:

```typescript
import { CacheMetadataTracker } from '@/cache/cache-metadata'

export type PublicCacheMeta = {
  cacheTag: string
  browserTTL: number
  cdnTTL: number
  debugHeaders: Record<string, string>
}
```

In each method (`getCollectionList`, `getCollectionEntry`, `getSingletonEntry`):
- Create `const tracker = new CacheMetadataTracker()` at the start
- Pass `tracker` to `kvService.getSnapshot(kv, versionedKey, tracker)`
- Include `debugHeaders: tracker.toHeaders()` in the returned `cache` object

**Step 7: Apply debug headers in publicController**

Modify `apps/api/src/public/public.controller.ts`:

Update `setPublicCacheHeaders` to accept and spread debug headers:

```typescript
function setPublicCacheHeaders(
  headers: CacheHeaders,
  cacheTag: string,
  browserTTL: number,
  cdnTTL: number,
  debugHeaders?: Record<string, string>
) {
  // ... existing headers unchanged ...
  if (debugHeaders) {
    for (const [key, value] of Object.entries(debugHeaders)) {
      headers[key] = value
    }
  }
}
```

Update all call sites to pass `result.data.cache.debugHeaders`.

**Step 8: Run all public and cache tests**

Run: `cd apps/api && bunx vitest run src/cache/ src/public/`
Expected: PASS

**Step 9: Commit**

```bash
git add apps/api/src/cache/cache-metadata.ts apps/api/src/cache/cache-metadata.test.ts \
  apps/api/src/cache/kv.service.ts apps/api/src/public/public.service.ts \
  apps/api/src/public/public.controller.ts
git commit -m "feat: add X-Cache-Status, X-Cache-Source, X-Response-Time debug headers"
```

---

### Task 4: Cache CORS origin resolution per tenant

**Files:**
- Modify: `apps/api/src/app.ts:84-106`
- Create: `apps/api/src/tenants/cors-cache.ts`
- Create: `apps/api/src/tenants/cors-cache.test.ts`

**Context:** `resolveAllowedCorsOrigin` in `app.ts` (line 84) queries D1 on every request with an `Origin` header to check tenant CORS config. This is a hot path — tenant CORS settings rarely change.

**Step 1: Write the failing test**

Create `apps/api/src/tenants/cors-cache.test.ts`:

```typescript
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCachedCorsOrigin, __resetCorsCacheForTests } from '@/tenants/cors-cache'

describe('getCachedCorsOrigin', () => {
  afterEach(() => {
    __resetCorsCacheForTests()
  })

  it('calls resolver on first lookup for a tenant', async () => {
    const resolver = vi.fn().mockResolvedValue('https://example.com')
    const result = await getCachedCorsOrigin('acme', resolver)
    expect(result).toBe('https://example.com')
    expect(resolver).toHaveBeenCalledOnce()
  })

  it('returns cached value on subsequent lookups', async () => {
    const resolver = vi.fn().mockResolvedValue('https://example.com')
    await getCachedCorsOrigin('acme', resolver)
    const result = await getCachedCorsOrigin('acme', resolver)
    expect(result).toBe('https://example.com')
    expect(resolver).toHaveBeenCalledOnce()
  })

  it('caches null (no CORS configured)', async () => {
    const resolver = vi.fn().mockResolvedValue(null)
    await getCachedCorsOrigin('acme', resolver)
    await getCachedCorsOrigin('acme', resolver)
    expect(resolver).toHaveBeenCalledOnce()
  })

  it('caches per tenant slug', async () => {
    const resolver = vi.fn()
      .mockResolvedValueOnce('https://acme.com')
      .mockResolvedValueOnce('https://beta.com')
    await getCachedCorsOrigin('acme', resolver)
    await getCachedCorsOrigin('beta', resolver)
    expect(resolver).toHaveBeenCalledTimes(2)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bunx vitest run src/tenants/cors-cache.test.ts`
Expected: FAIL — module not found

**Step 3: Implement CORS cache**

Create `apps/api/src/tenants/cors-cache.ts`:

```typescript
const CORS_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

type CorsEntry = { value: string | null; expiresAtMs: number }
const corsCache = new Map<string, CorsEntry>()

export async function getCachedCorsOrigin(
  tenantSlug: string,
  resolver: (slug: string) => Promise<string | null>
): Promise<string | null> {
  const cached = corsCache.get(tenantSlug)
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.value
  }

  const value = await resolver(tenantSlug)
  corsCache.set(tenantSlug, {
    value,
    expiresAtMs: Date.now() + CORS_CACHE_TTL_MS,
  })
  return value
}

export function __resetCorsCacheForTests(): void {
  corsCache.clear()
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bunx vitest run src/tenants/cors-cache.test.ts`
Expected: PASS

**Step 5: Integrate into resolveAllowedCorsOrigin**

In `apps/api/src/app.ts`, modify the `resolveAllowedCorsOrigin` function (lines 84-106):

```typescript
import { getCachedCorsOrigin } from '@/tenants/cors-cache'

async function resolveAllowedCorsOrigin(request: Request): Promise<string | null> {
  const origin = request.headers.get('origin')
  if (!origin) return null
  const normalizedOrigin = normalizeOrigin(origin)
  const pathname = new URL(request.url).pathname
  const tenantSlug = extractTenantSlug(pathname)

  const baseUrl = (env as Partial<Env>).BASE_URL
  if (baseUrl && normalizeOrigin(baseUrl) === normalizedOrigin) {
    return origin
  }

  if (tenantSlug) {
    const corsOrigin = await getCachedCorsOrigin(tenantSlug, async (slug) => {
      const db = createDb((env as Env).DB)
      const tenantResult = await tenantsService.findByIdOrSlug(db, slug)
      return tenantResult.success ? (tenantResult.data.corsOrigin ?? null) : null
    })

    if (corsOrigin) {
      return normalizeOrigin(corsOrigin) === normalizedOrigin ? origin : null
    }
  }

  return CORS_ALLOWED_ORIGINS.has(normalizedOrigin) ? origin : null
}
```

**Step 6: Run existing app tests**

Run: `cd apps/api && bunx vitest run`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/tenants/cors-cache.ts apps/api/src/tenants/cors-cache.test.ts \
  apps/api/src/app.ts
git commit -m "perf: cache tenant CORS origin resolution (5-min TTL)"
```

---

### Task 5: Move webhook producer initialization to startup

**Files:**
- Modify: `apps/api/src/commands/commands.controller.ts:14,55-62`
- Modify: `apps/api/src/app.ts` (startup section ~line 498)

**Context:** Webhook producer initialization is lazily triggered on first command execution (module-level boolean guard in `commands.controller.ts:14`). If the commands endpoint is never called, webhooks never initialize. Move to startup.

**Step 1: Extract initialization into a function**

In `apps/api/src/commands/commands.controller.ts`:
- Remove the `let webhookProducerInitialized = false` (line 14) and the conditional init block (lines 55-62)
- Export a function for external initialization:

```typescript
export function initializeWebhookProducerIfNeeded(
  workerEnv: Env,
  eventBus: EventBus
): void {
  if (!workerEnv.WEBHOOK_QUEUE) return
  try {
    initWebhookProducer(eventBus, workerEnv.DB, workerEnv.WEBHOOK_QUEUE)
  } catch (err) {
    logger.error('webhook_producer_init_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
```

**Step 2: Call from startup in app.ts**

In `apps/api/src/app.ts`, after the existing startup code (~line 506), add:

```typescript
import { initializeWebhookProducerIfNeeded } from '@/commands/commands.controller'
import { eventBus } from '@/events/event-bus'

// After existing startup code:
initializeWebhookProducerIfNeeded(startupEnv as Env, eventBus)
```

**Step 3: Run existing tests**

Run: `cd apps/api && bunx vitest run src/commands/`
Expected: PASS (update mocks if needed since the guard flag is removed)

**Step 4: Commit**

```bash
git add apps/api/src/commands/commands.controller.ts apps/api/src/app.ts
git commit -m "fix: move webhook producer init from lazy to startup"
```

---

### Task 6: Add cache warming on startup

**Files:**
- Create: `apps/api/src/cache/cache-warming.ts`
- Create: `apps/api/src/cache/cache-warming.test.ts`
- Modify: `apps/api/src/app.ts` (startup section)

**Context:** SonicJs pre-loads collection snapshots into KV on worker startup, reducing cold-start latency for the first request. EdgeCMS currently generates snapshots only on-demand.

**Step 1: Write the failing test**

Create `apps/api/src/cache/cache-warming.test.ts`:

```typescript
import { describe, expect, it, vi } from 'vitest'
import { warmPublicCache } from '@/cache/cache-warming'

const mockKv = {
  get: vi.fn().mockResolvedValue(null),
  put: vi.fn().mockResolvedValue(undefined),
}

describe('warmPublicCache', () => {
  it('calls getCollectionList for each active collection', async () => {
    const mockDb = {} as any
    const mockCollections = [
      { id: '1', slug: 'articles', singleton: false, defaultLocale: 'en' },
      { id: '2', slug: 'settings', singleton: true, defaultLocale: 'en' },
    ]
    const mockGetCollections = vi.fn().mockResolvedValue(mockCollections)
    const mockGetCollectionList = vi.fn().mockResolvedValue({ success: true, data: {} })
    const mockGetSingletonEntry = vi.fn().mockResolvedValue({ success: true, data: {} })

    const result = await warmPublicCache({
      db: mockDb,
      kv: mockKv as any,
      getCollections: mockGetCollections,
      getCollectionList: mockGetCollectionList,
      getSingletonEntry: mockGetSingletonEntry,
    })

    expect(mockGetCollections).toHaveBeenCalledOnce()
    expect(mockGetCollectionList).toHaveBeenCalledWith(
      expect.objectContaining({ collectionSlug: 'articles' })
    )
    expect(mockGetSingletonEntry).toHaveBeenCalledWith(
      expect.objectContaining({ collectionSlug: 'settings' })
    )
    expect(result.warmed).toBe(2)
  })

  it('continues on individual collection failure', async () => {
    const mockDb = {} as any
    const mockCollections = [
      { id: '1', slug: 'articles', singleton: false, defaultLocale: 'en' },
      { id: '2', slug: 'pages', singleton: false, defaultLocale: 'en' },
    ]
    const mockGetCollections = vi.fn().mockResolvedValue(mockCollections)
    const mockGetCollectionList = vi.fn()
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValueOnce({ success: true, data: {} })
    const mockGetSingletonEntry = vi.fn()

    const result = await warmPublicCache({
      db: mockDb,
      kv: mockKv as any,
      getCollections: mockGetCollections,
      getCollectionList: mockGetCollectionList,
      getSingletonEntry: mockGetSingletonEntry,
    })

    expect(result.warmed).toBe(1)
    expect(result.failed).toBe(1)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bunx vitest run src/cache/cache-warming.test.ts`
Expected: FAIL — module not found

**Step 3: Implement cache warming**

Create `apps/api/src/cache/cache-warming.ts`:

```typescript
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'

type WarmCacheParams = {
  db: Database
  kv: KVNamespace
  getCollections: (db: Database) => Promise<
    Array<{ id: string; slug: string; singleton: boolean; defaultLocale: string }>
  >
  getCollectionList: (params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
    page: number
    perPage: number
  }) => Promise<unknown>
  getSingletonEntry: (params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
  }) => Promise<unknown>
}

type WarmCacheResult = { warmed: number; failed: number }

export async function warmPublicCache(params: WarmCacheParams): Promise<WarmCacheResult> {
  const { db, kv, getCollections, getCollectionList, getSingletonEntry } = params

  const collections = await getCollections(db)
  let warmed = 0
  let failed = 0

  for (const collection of collections) {
    try {
      if (collection.singleton) {
        await getSingletonEntry({
          db,
          kv,
          collectionSlug: collection.slug,
          locale: collection.defaultLocale,
        })
      } else {
        await getCollectionList({
          db,
          kv,
          collectionSlug: collection.slug,
          locale: collection.defaultLocale,
          page: 1,
          perPage: 20,
        })
      }
      warmed++
    } catch (err) {
      failed++
      logger.warn('cache_warm_failed', {
        collection: collection.slug,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  logger.info('cache_warming_complete', { warmed, failed, total: collections.length })
  return { warmed, failed }
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bunx vitest run src/cache/cache-warming.test.ts`
Expected: PASS

**Step 5: Wire up in app.ts startup**

In `apps/api/src/app.ts`, add a non-blocking cache warm call at the end of the startup section:

```typescript
import { warmPublicCache } from '@/cache/cache-warming'
import { publicService } from '@/public/public.service'
import { collectionsRepository } from '@/collections/collections.repository'

// Fire and forget — don't block worker startup
void warmPublicCache({
  db: createDb(startupEnv.DB),
  kv: startupEnv.CACHE,
  getCollections: async (db) => {
    const result = await collectionsRepository.findAll(db)
    return result.map((c) => ({
      id: c.id,
      slug: c.slug,
      singleton: c.singleton,
      defaultLocale: c.defaultLocale ?? 'en',
    }))
  },
  getCollectionList: (params) => publicService.getCollectionList(params),
  getSingletonEntry: (params) => publicService.getSingletonEntry(params),
})
```

**Step 6: Run all tests**

Run: `cd apps/api && bunx vitest run`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/cache/cache-warming.ts apps/api/src/cache/cache-warming.test.ts \
  apps/api/src/app.ts
git commit -m "feat: warm public cache on worker startup"
```

---

## Execution Order

Tasks are independent and can be parallelized, but this order minimizes conflicts in shared files:

1. Task 1 (duplicate export fix) — trivial, do first
2. Task 2 (flattenLocaleFields extraction) — touches entries + snapshot services
3. Task 5 (webhook init) — touches app.ts and commands.controller
4. Task 4 (CORS caching) — touches app.ts
5. Task 3 (cache debug headers) — touches kv.service, public.service, public.controller
6. Task 6 (cache warming) — touches app.ts, depends on public.service being stable

Tasks 1, 2, and 5 can run in parallel (no file overlap). Tasks 3, 4, 6 each touch `app.ts` and should run sequentially.
