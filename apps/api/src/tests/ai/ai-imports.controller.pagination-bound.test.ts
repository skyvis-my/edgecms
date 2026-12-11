/**
 * Round-4 limits lane (b1) — the AI import review route handed raw query-string
 * values to `Number()` and the repository bounded `perPage` on the top edge only,
 * so `?perPage=-1` / `?perPage=abc` reached drizzle's `.limit()` as a negative or
 * NaN argument. drizzle-orm 0.45.4 emits NO `limit` clause for those values (see
 * imports.repository.pagination-bound.test.ts), so one query-string value turned a
 * paginated read of `ai_suggestions` — including the `suggested_value_json`,
 * `edited_value_json` and `citations_json` blobs — into a full table scan.
 *
 * This test drives the real route against real SQLite so the boundary, not just
 * the arithmetic, is covered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { aiImportBatches, aiSuggestionSets, aiSuggestions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const mockWorkerEnv = {
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  MEDIA: {} as R2Bucket,
  ENABLE_AI_IMPORT_REVIEW: 'true',
}

vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: { derive: () => ({ user: { id: 'u1' } }) },
  }),
}))

const { aiImportsController } = await import(`../../ai/ai-imports.controller?bypass=${Date.now()}`)

// No tenant context is resolved in this harness, so the route reads under the
// 'global' tenantScope fallback that imports.repository applies.
const TENANT = 'global'
const BATCH = 'batch-bound-1'
const SET = 'set-bound-1'
const SEEDED = 150

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  vi.clearAllMocks()
  harness = await createRealD1()
  db = createDb(harness.db)
  mockWorkerEnv.DB = harness.db as unknown as D1Database

  const stamp = (n: number) => new Date(2026, 0, 1, 0, 0, n).toISOString()
  await db.insert(aiImportBatches).values({
    id: BATCH,
    tenantId: TENANT,
    createdByUserId: 'u1',
    status: 'ready_for_review',
    intent: 'seed',
    sourceCount: 0,
    createdAt: stamp(0),
    updatedAt: stamp(0),
  })
  await db.insert(aiSuggestionSets).values({
    id: SET,
    batchId: BATCH,
    tenantId: TENANT,
    status: 'ready',
    createdAt: stamp(0),
    updatedAt: stamp(0),
  })
  await db.insert(aiSuggestions).values(
    Array.from({ length: SEEDED }, (_, i) => ({
      id: `sug-${i}`,
      suggestionSetId: SET,
      tenantId: TENANT,
      status: 'pending' as const,
      operation: 'create_entry' as const,
      // Each row carries blob-shaped payload, as the real rows do.
      suggestedValueJson: { title: `post ${i}`, body: 'x'.repeat(64) },
      confidence: 90,
      citationsJson: [{ url: `https://example.test/${i}` }],
      createdAt: stamp(i),
      updatedAt: stamp(i),
    }))
  )
})

afterEach(() => {
  harness?.close()
})

const app = new Elysia().use(aiImportsController)

async function suggestionsFor(query: string): Promise<{ rows: unknown[]; total: number }> {
  const response = await app.handle(new Request(`http://localhost/import-batches/${BATCH}?${query}`))
  const body = (await response.json().catch(() => null)) as {
    success?: boolean
    data?: { suggestions: { rows: unknown[]; total: number } }
    error?: { code?: string; message?: string }
  } | null
  if (response.status !== 200) {
    throw new Error(`route returned ${response.status}: ${JSON.stringify(body)}`)
  }
  const suggestions = body?.data?.suggestions
  if (!suggestions) throw new Error('route returned no suggestions payload')
  return suggestions
}

describe('GET /import-batches/:batchId pagination bound', () => {
  it('returns the full page for a well-formed request', async () => {
    const { rows, total } = await suggestionsFor('page=1&perPage=25')
    expect(total).toBe(SEEDED)
    expect(rows).toHaveLength(25)
  })

  it('caps a negative perPage instead of returning every row', async () => {
    const { rows } = await suggestionsFor('page=1&perPage=-1')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThanOrEqual(100)
  })

  it('caps an unparsable perPage instead of returning every row', async () => {
    const { rows } = await suggestionsFor('page=1&perPage=abc')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThanOrEqual(100)
  })

  it('caps an oversized perPage at 100', async () => {
    const { rows } = await suggestionsFor('page=1&perPage=100000')
    expect(rows.length).toBeLessThanOrEqual(100)
  })

  it('never skips rows for a zero or negative page', async () => {
    for (const page of ['0', '-5', 'abc']) {
      const { rows } = await suggestionsFor(`page=${page}&perPage=20`)
      expect(rows).toHaveLength(20)
    }
  })

  it('stays inside the 10000-row page window for a huge page', async () => {
    const { rows } = await suggestionsFor('page=1000000&perPage=100')
    expect(rows.length).toBeLessThanOrEqual(100)
  })
})
