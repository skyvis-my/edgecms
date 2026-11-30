/**
 * Round-5 root landing: an entry at `status='scheduled'` with no `publishAt`
 * must not be publicly visible.
 *
 * `publicEntryStatuses` includes 'scheduled' (shared/schemas/entry.ts:27) so a
 * scheduled row becomes readable as soon as its window opens, which is the
 * intended design (the scheduler may be late). But the window predicate at
 * entries.repository.ts:55 passes ANY row whose `publishAt` is NULL, so the
 * combination `status='scheduled' AND publish_at IS NULL` is public immediately.
 *
 * That state is reachable from the admin REST boundary, verified leg by leg:
 *   - entries.controller.ts:196-212  PUT body takes `status: t.Optional(t.String())`
 *     and has NO publishAt field at all, so the date can never be supplied here.
 *   - entries.service.ts:978-999     validates only `isEntryStatus` + `validateTransition`.
 *     (File is shared with another lane, so this test pins the lifecycle leg
 *     directly rather than calling through the service.)
 *   - scheduling/lifecycle.service.ts:21  VALID_TRANSITIONS maps draft -> scheduled,
 *     asserted below, so the transition the PUT relies on is permitted.
 * The command path does NOT produce it: handleSchedulePublish writes status and
 * publishAt together behind an `isValidScheduleAt` guard (scheduling-handlers.ts:115).
 *
 * One predicate serves both delivery paths: /api/public reads through
 * `findVisibleByCollection`, and since lane d1 the GraphQL resolvers do too, so
 * closing it here closes GraphQL as well. The JS twin in
 * cache/snapshot.service.ts:121-141 has the same hole (`entry.publishAt && …`, so
 * NULL passes) at three call sites (:277, :404, :411) and is owned by lane d2, so it
 * is handed over rather than edited here; until that copy matches, the snapshot path
 * can still serve an undated scheduled entry.
 *
 * Real SQL (test-utils/real-d1 + actual migrations), not a mock chain.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-undated'
const PAST = '2001-02-03T04:05:06.000Z'
const FUTURE = '2999-01-01T00:00:00.000Z'
const NOW = '2026-06-09T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seedCollection(): Promise<void> {
  await harness.execute(
    `INSERT INTO collections
       (id, name, slug, singleton, fields, defaultLocale, supportedLocales, createdAt, updatedAt, tenantId)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      'col-posts',
      'posts',
      'posts',
      0,
      JSON.stringify([{ name: 'title', type: 'text', localizable: false }]),
      'en',
      JSON.stringify(['en']),
      PAST,
      PAST,
      TENANT,
    ]
  )
}

async function seedEntry(opts: {
  id: string
  status: string
  publishAt?: string | null
  unpublishAt?: string | null
}): Promise<void> {
  await harness.execute(
    `INSERT INTO entries
       (id, collectionId, slug, status, data, version, createdAt, updatedAt, publish_at, unpublish_at, tenant_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      opts.id,
      'col-posts',
      opts.id,
      opts.status,
      JSON.stringify({ title: opts.id }),
      1,
      PAST,
      PAST,
      opts.publishAt ?? null,
      opts.unpublishAt ?? null,
      TENANT,
    ]
  )
}

async function visibleIds(): Promise<string[]> {
  const result = await entriesRepository.findVisibleByCollection(db, {
    collectionId: 'col-posts',
    now: NOW,
    skipCount: true,
  })
  return result.rows.map((row) => row.id).sort()
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seedCollection()
})

afterEach(() => {
  harness.close()
})

describe('public visibility of an undated scheduled entry', () => {
  it('keeps the reachability premise honest: draft -> scheduled is a permitted transition', () => {
    // If this ever returns invalid, the PUT path below cannot produce the state
    // and the guard becomes dead weight worth deleting rather than a security fix.
    expect(validateTransition('draft', 'scheduled').valid).toBe(true)
  })

  it('does not publish a scheduled entry that has no publish date', async () => {
    await seedEntry({ id: 'e-undated-scheduled', status: 'scheduled' })

    const ids = await visibleIds()
    expect(ids).not.toContain('e-undated-scheduled')
  })

  it('still publishes due scheduled and dateless published content (no over-blocking)', async () => {
    // Positive controls: the negative assertion above must not be achieved by
    // narrowing visibility generally.
    await seedEntry({ id: 'e-scheduled-due', status: 'scheduled', publishAt: PAST })
    await seedEntry({ id: 'e-published-undated', status: 'published' })
    await seedEntry({ id: 'e-published-due', status: 'published', publishAt: PAST })

    expect(await visibleIds()).toEqual([
      'e-published-due',
      'e-published-undated',
      'e-scheduled-due',
    ])
  })

  it('keeps a future-dated scheduled entry hidden', async () => {
    await seedEntry({ id: 'e-scheduled-future', status: 'scheduled', publishAt: FUTURE })
    await seedEntry({ id: 'e-published-undated', status: 'published' })

    expect(await visibleIds()).toEqual(['e-published-undated'])
  })

  it('keeps an undated scheduled entry hidden behind an unpublish window too', async () => {
    // Guards the interaction: the new clause must not short-circuit the other two.
    await seedEntry({
      id: 'e-undated-scheduled',
      status: 'scheduled',
      unpublishAt: FUTURE,
    })
    await seedEntry({ id: 'e-published-taking-down', status: 'published', unpublishAt: PAST })
    await seedEntry({ id: 'e-published-live', status: 'published', unpublishAt: FUTURE })

    expect(await visibleIds()).toEqual(['e-published-live'])
  })

  it('leaves non-public statuses unreachable regardless of dates', async () => {
    await seedEntry({ id: 'e-draft', status: 'draft' })
    await seedEntry({ id: 'e-archived', status: 'archived', publishAt: PAST })

    expect(await visibleIds()).toEqual([])
  })
})
