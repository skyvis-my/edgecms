import { beforeEach, describe, expect, it } from 'bun:test'
import { Database as BunSqlite } from 'bun:sqlite'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import type { Database } from '@/database/db'
import { outboxRepository } from '@/webhooks/outbox.repository'
import { sweepCacheTags } from '@/cache/snapshot.service'

function createTestDb(): { db: Database; sqlite: BunSqlite } {
  const sqlite = new BunSqlite(':memory:')
  sqlite.exec(`
    CREATE TABLE webhook_outbox (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      tenant_scope TEXT NOT NULL DEFAULT 'global',
      command_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE cache_tags (
      id TEXT PRIMARY KEY,
      tag TEXT NOT NULL,
      "snapshotKey" TEXT NOT NULL,
      "createdAt" TEXT NOT NULL
    );
  `)
  const db = drizzleBunSqlite(sqlite) as unknown as Database
  return { db, sqlite }
}

const OLD = '2020-01-01T00:00:00.000Z'

let db: Database
let sqlite: BunSqlite

beforeEach(() => {
  const created = createTestDb()
  db = created.db
  sqlite = created.sqlite
})

async function seedOutbox(
  eventId: string,
  status: string,
  createdAt: string,
  tenantScope = 'global'
) {
  await outboxRepository.enqueue(db, {
    eventId,
    eventType: 'entry.created',
    payload: {},
    tenantScope,
  })
  sqlite.run('UPDATE webhook_outbox SET status = ?1, created_at = ?2 WHERE event_id = ?3', [
    status,
    createdAt,
    eventId,
  ])
}

function outboxIds(): string[] {
  return sqlite
    .query('SELECT event_id FROM webhook_outbox ORDER BY event_id')
    .all()
    .map((r) => String((r as { event_id: unknown }).event_id))
}

describe('outbox sent-row pruning (scheduler retention sweep)', () => {
  it('prunes only terminal rows older than the cutoff', async () => {
    await seedOutbox('old-sent', 'sent', OLD)
    await seedOutbox('old-failed', 'failed', OLD)
    await seedOutbox('old-pending', 'pending', OLD)
    await seedOutbox('fresh-sent', 'sent', new Date().toISOString())

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30 })

    expect(pruned).toBe(2)
    expect(outboxIds()).toEqual(['fresh-sent', 'old-pending'])
  })

  it('is bounded by limit, oldest first', async () => {
    await seedOutbox('a-old', 'sent', '2020-01-01T00:00:00.000Z')
    await seedOutbox('b-old', 'sent', '2020-02-01T00:00:00.000Z')
    await seedOutbox('c-old', 'sent', '2020-03-01T00:00:00.000Z')

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30, limit: 2 })

    expect(pruned).toBe(2)
    expect(outboxIds()).toEqual(['c-old'])
  })

  it('tenant-scoped prune deletes only that tenant_scope rows', async () => {
    await seedOutbox('acme-old', 'sent', OLD, 'tenant-acme')
    await seedOutbox('other-old', 'sent', '2020-01-02T00:00:00.000Z', 'tenant-other')

    const pruned = await outboxRepository.pruneSent(db, {
      olderThanDays: 30,
      tenantId: 'tenant-acme',
    })

    expect(pruned).toBe(1)
    expect(outboxIds()).toEqual(['other-old'])
  })
})

describe('sweepCacheTags (scheduler cache sweep)', () => {
  function seedTag(id: string, snapshotKey: string, createdAt: string) {
    sqlite.run('INSERT INTO cache_tags (id, tag, "snapshotKey", "createdAt") VALUES (?1, ?2, ?3, ?4)', [
      id,
      'collection:c1',
      snapshotKey,
      createdAt,
    ])
  }

  function tagIds(): string[] {
    return sqlite
      .query('SELECT id FROM cache_tags ORDER BY id')
      .all()
      .map((r) => String((r as { id: unknown }).id))
  }

  it('deletes aged rows and legacy versioned-key rows, keeps fresh rows', async () => {
    const fresh = new Date().toISOString()
    seedTag('aged-1', 'snapshot:entry:1:en', '2020-01-01T00:00:00.000Z')
    seedTag('fresh-1', 'snapshot:entry:2:en', fresh)
    seedTag('legacy-1', 'v3:snapshot:entry:3:en', fresh)

    const result = await sweepCacheTags(db, { maxAgeSeconds: 3600 })

    expect(result.agedDeleted).toBe(1)
    expect(result.legacyDeleted).toBe(1)
    expect(tagIds()).toEqual(['fresh-1'])
  })
})
