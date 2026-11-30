/**
 * Round-5 root landing Q1: the JavaScript twin of the public visibility predicate
 * in `cache/snapshot.service.ts` must agree with the SQL one in
 * `entries/entries.repository.ts`.
 *
 * Why this file needs the same fix at all: the list path takes rows FROM
 * `findVisibleByCollection` (:265) so the SQL clause covers it, but
 * `generateEntrySnapshot` fetches the entry UNFILTERED via
 * `findByCollectionAndSlug` / `findById` (:378-393) and its only gate is
 * `isEntryVisibleAtRequestTime` (:404). Before this change an entry at
 * `status='scheduled'` with `publish_at IS NULL` -- reachable from the admin REST
 * PUT, which accepts `status` and has no publishAt field -- returned a full
 * snapshot while the SQL path correctly hid it.
 *
 * Real SQLite, real repository, real snapshot builder: the point of the test is the
 * AGREEMENT between the two implementations of one rule, which a mock cannot show.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { snapshotService } from '@/cache/snapshot.service'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-snapvis'
const PAST = '2001-02-03T04:05:06.000Z'
const FUTURE = '2999-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seedEntry(id: string, status: string, publishAt: string | null): Promise<void> {
  await harness.execute(
    `INSERT INTO entries
       (id, collectionId, slug, status, data, version, createdAt, updatedAt, publish_at, unpublish_at, tenant_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      id,
      'col-snap',
      id,
      status,
      JSON.stringify({ title: id }),
      1,
      PAST,
      PAST,
      publishAt,
      null,
      TENANT,
    ]
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await harness.execute(
    `INSERT INTO collections
       (id, name, slug, singleton, fields, defaultLocale, supportedLocales, createdAt, updatedAt, tenantId)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      'col-snap',
      'snaps',
      'snaps',
      0,
      JSON.stringify([{ name: 'title', type: 'text', localizable: false }]),
      'en',
      JSON.stringify(['en']),
      PAST,
      PAST,
      TENANT,
    ]
  )
})

afterEach(() => {
  harness.close()
})

describe('snapshot visibility must match the SQL visibility predicate', () => {
  it('refuses an entry that is scheduled with no publish date', async () => {
    await seedEntry('e-undated', 'scheduled', null)
    expect(await snapshotService.generateEntrySnapshot(db, 'snaps', 'e-undated', 'en', TENANT)).toBeNull()
  })

  it('still builds snapshots for due scheduled and dateless published entries', async () => {
    await seedEntry('e-scheduled-due', 'scheduled', PAST)
    await seedEntry('e-published-undated', 'published', null)

    expect(await snapshotService.generateEntrySnapshot(db, 'snaps', 'e-scheduled-due', 'en', TENANT)).not.toBeNull()
    expect(await snapshotService.generateEntrySnapshot(db, 'snaps', 'e-published-undated', 'en', TENANT)).not.toBeNull()
  })

  it('still refuses a future-dated scheduled entry', async () => {
    await seedEntry('e-future', 'scheduled', FUTURE)
    expect(await snapshotService.generateEntrySnapshot(db, 'snaps', 'e-future', 'en', TENANT)).toBeNull()
  })

  it('agrees with findVisibleByCollection over the same rows', async () => {
    await seedEntry('e-undated', 'scheduled', null)
    await seedEntry('e-scheduled-due', 'scheduled', PAST)
    await seedEntry('e-published-undated', 'published', null)
    await seedEntry('e-future', 'scheduled', FUTURE)

    const sqlVisible = new Set(
      (await entriesRepository.findVisibleByCollection(db, {
        collectionId: 'col-snap',
        skipCount: true,
      })).rows.map((row) => row.id)
    )

    // Every entry the snapshot path serves must be in the SQL-visible set, and
    // vice versa -- two definitions of one rule drifting apart is the defect.
    for (const id of ['e-undated', 'e-scheduled-due', 'e-published-undated', 'e-future']) {
      const snapshotVisible =
        (await snapshotService.generateEntrySnapshot(db, 'snaps', id, 'en', TENANT)) !== null
      expect({ id, snapshotVisible, sqlVisible: sqlVisible.has(id) }).toEqual({
        id,
        snapshotVisible: sqlVisible.has(id),
        sqlVisible: sqlVisible.has(id),
      })
    }
  })
})
