/**
 * C2-CMD-CAPS defect 1: one bulkUpdate request must have ONE outcome.
 *
 * handleBulkUpdate (src/commands/handlers/entry-handlers.ts) built its batched
 * statement leg from `updates.status` / `updates.data` verbatim
 * (entry-handlers.ts:313-315) while the sequential leg routed the same payload
 * through entriesService.update, which validates the status enum
 * (entries.service.ts:978), the lifecycle state machine (:991), the localized
 * field shape (:956) and the declared field types (:968). The only guard the
 * batched leg had was isBlockedLifecycleStatusChange
 * (entry-handlers.ts:255-270), which covers `scheduled`/`published`
 * (shared/schemas/entry.ts:32) and nothing else.
 *
 * So whether a payload landed depended on whether `db.batch()` threw at :347:
 * `{status:'pulbished'}` silently rewrote up to 100 rows into a status no read
 * path matches (public queries filter `status='published'`,
 * src/public/query-filter.ts:312) behind a success response.
 *
 * These tests run the real handler against the real-SQL D1 harness and drive
 * BOTH legs with the SAME payload:
 *   - batched leg  -> the real db (has .batch(), prefetched targets)
 *   - sequential leg -> a Proxy that hides `batch` (canBatch false, so the
 *     per-entry entriesService.update path runs)
 * and assert the legs agree on success/error code and leave the rows untouched.
 * Nothing asserts on stub call records.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../../test-utils/real-d1'
import { handleBulkUpdate } from '../../../commands/handlers/entry-handlers'
import type { CommandContext } from '../../../commands/engine'

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

/** Collection contract: `title` is localizable, `views` is a plain number. */
const FIELDS = [
  { name: 'title', type: 'text', required: false, localizable: true },
  { name: 'views', type: 'number', required: false, localizable: false },
]

async function seedEntry(id: string, status = 'draft', data: Record<string, unknown> = {}) {
  await db.insert(entries).values({
    id,
    collectionId: 'c1',
    slug: `post-${id}`,
    status,
    data,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: TENANT,
  })
}

async function readEntry(id: string) {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

async function snapshotCount(entryId: string) {
  const rows = await db
    .select({ id: entryVersions.id })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
  return rows.length
}

/** Real db: `.batch()` present, so the batched statement leg is taken. */
function batchedCtx(base: Database): CommandContext {
  return makeCtx(base, false)
}

/** Same real db with `batch` hidden: forces the sequential entriesService.update leg. */
function sequentialCtx(base: Database): CommandContext {
  return makeCtx(base, true)
}

function makeCtx(base: Database, hideBatch: boolean): CommandContext {
  const wrapper = new Proxy(base as object, {
    get(target, prop) {
      if (hideBatch && prop === 'batch') return undefined
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  return {
    db: wrapper,
    actor: { userId: 'u1', source: 'ai' },
    tenantScope: TENANT,
    waitUntil: (promise: Promise<unknown>) => {
      void promise.catch(() => undefined)
    },
  } as CommandContext
}

async function runBothLegs(payload: { entryIds: string[]; updates: Record<string, unknown> }) {
  const batched = await handleBulkUpdate(batchedCtx(db), payload)
  const sequential = await handleBulkUpdate(sequentialCtx(db), payload)
  return { batched, sequential }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await db.insert(collections).values({
    id: 'c1',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: FIELDS,
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await seedEntry('e1', 'draft', { title: { en: 'One' } })
  await seedEntry('e2', 'draft', { title: { en: 'Two' } })
})

afterEach(() => {
  harness?.close()
})

describe('bulkUpdate validation parity across the batched and sequential legs (real D1)', () => {
  it('rejects an out-of-enum status on BOTH legs with the same code and writes nothing', async () => {
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1', 'e2'],
      updates: { status: 'pulbished' },
    })

    expect(batched.success).toBe(false)
    expect(sequential.success).toBe(false)
    // The batched leg must not be the one that lands the typo.
    expect(batched.error?.code).toBe(sequential.error?.code)
    expect(batched.error?.code).toBe('VALIDATION_ERROR')
    expect(batched.error?.message).toContain('pulbished')

    for (const id of ['e1', 'e2']) {
      const row = await readEntry(id)
      expect(row?.status).toBe('draft')
      expect(row?.version).toBe(1)
      expect(await snapshotCount(id)).toBe(0)
    }
  })

  it('rejects a non-locale-map value for a localizable field on BOTH legs and writes nothing', async () => {
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1', 'e2'],
      updates: { data: { title: 'plain string, not a locale object' } },
    })

    expect(batched.success).toBe(false)
    expect(sequential.success).toBe(false)
    expect(batched.error?.code).toBe(sequential.error?.code)
    expect(batched.error?.code).toBe('VALIDATION_ERROR')
    expect(batched.error?.message).toContain('title')

    for (const id of ['e1', 'e2']) {
      const row = await readEntry(id)
      expect(row?.data).toEqual({ title: { en: id === 'e1' ? 'One' : 'Two' } })
      expect(row?.version).toBe(1)
      expect(await snapshotCount(id)).toBe(0)
    }
  })

  it('rejects a declared-field type violation on BOTH legs and writes nothing', async () => {
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1', 'e2'],
      updates: { data: { views: 'not-a-number' } },
    })

    expect(batched.success).toBe(false)
    expect(sequential.success).toBe(false)
    expect(batched.error?.code).toBe(sequential.error?.code)
    expect(batched.error?.code).toBe('VALIDATION_ERROR')

    for (const id of ['e1', 'e2']) {
      expect((await readEntry(id))?.version).toBe(1)
      expect(await snapshotCount(id)).toBe(0)
    }
  })

  it('rejects an in-enum but illegal transition (draft -> archived) on BOTH legs and writes nothing', async () => {
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1', 'e2'],
      updates: { status: 'archived' },
    })

    expect(batched.success).toBe(false)
    expect(sequential.success).toBe(false)
    expect(batched.error?.code).toBe(sequential.error?.code)
    // The handler already reports status problems as INVALID_STATUS_TRANSITION;
    // the point is that neither leg silently persists the illegal value.
    expect(batched.error?.code).toBe('INVALID_STATUS_TRANSITION')

    for (const id of ['e1', 'e2']) {
      expect((await readEntry(id))?.status).toBe('draft')
      expect((await readEntry(id))?.version).toBe(1)
      expect(await snapshotCount(id)).toBe(0)
    }
  })

  it('keeps a valid payload working on BOTH legs (no over-tightening)', async () => {
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1'],
      updates: { data: { title: { en: 'Renamed' } } },
    })

    expect(batched.success).toBe(true)
    expect(sequential.success).toBe(true)
    expect(batched.data?.totalUpdated).toBe(1)
    expect(sequential.data?.totalUpdated).toBe(1)
  })

  it('treats an undeclared data key identically on BOTH legs (free-form data record is the contract)', async () => {
    // `updates.data` is Type.Record(String, Unknown()) in
    // packages/schemas/src/commands.ts:73 and entries.service.ts only validates
    // DECLARED fields, so an undeclared key is accepted by the non-command REST
    // path too. Pinned here so the batch leg cannot diverge from it in either
    // direction.
    const { batched, sequential } = await runBothLegs({
      entryIds: ['e1'],
      updates: { data: { reviewed: true } },
    })

    expect(batched.success).toBe(true)
    expect(sequential.success).toBe(true)
    expect(batched.data?.totalUpdated).toBe(1)
    expect(sequential.data?.totalUpdated).toBe(1)
  })
})
