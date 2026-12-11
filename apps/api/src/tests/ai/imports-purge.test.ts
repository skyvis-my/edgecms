import { Database as BunSqlite } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { aiImportService } from '../../ai/imports.service'

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findBySlug: vi.fn(), findById: vi.fn() },
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn() },
}))

vi.mock('@/assets/assets.repository', () => ({
  assetsRepository: { findById: vi.fn() },
}))

vi.mock('../../ai/imports.repository', () => ({
  aiImportsRepository: {
    createBatch: vi.fn(),
    findBatch: vi.fn(),
    updateBatch: vi.fn(),
    createSource: vi.fn(),
    listSources: vi.fn(),
    createSuggestionSet: vi.fn(),
    findSuggestionSet: vi.fn(),
    updateSuggestionSet: vi.fn(),
    latestSuggestionSet: vi.fn(),
    createSuggestions: vi.fn(),
    listSuggestions: vi.fn(),
    findSuggestion: vi.fn(),
    updateSuggestion: vi.fn(),
  },
}))

vi.mock('@/commands/engine', () => ({
  executeCommand: vi.fn(),
}))

vi.mock('../../ai/context/context-gateway', () => ({
  runContextTool: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../ai/wordpress-wxr-parser', () => ({
  stageWordPressImportCommands: vi.fn().mockReturnValue({ totalPosts: 1, commands: [] }),
  parseWordPressWxr: vi.fn(),
  gutenbergToTipTap: vi.fn(),
}))

const NOW = Date.parse('2026-06-08T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const EXPIRED = new Date(NOW - DAY).toISOString()
const FUTURE = new Date(NOW + 29 * DAY).toISOString()
const RECENT_ATTEMPT = new Date(NOW - 60_000).toISOString()
const OLD_ATTEMPT = new Date(NOW - 25 * 60 * 60 * 1000).toISOString()
const TENANT = 'tenant-acme'
const OTHER = 'tenant-other'

let sqlite: BunSqlite
let db: Database

beforeEach(() => {
  sqlite = new BunSqlite(':memory:')
  sqlite.exec(`
    CREATE TABLE ai_import_sources (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT 'global',
      kind TEXT NOT NULL,
      filename TEXT,
      content_type TEXT,
      size_bytes INTEGER,
      r2_object_key TEXT,
      existing_asset_id TEXT,
      expires_at TEXT NOT NULL,
      purged_at TEXT,
      purge_audit_json TEXT,
      extraction_status TEXT NOT NULL DEFAULT 'pending',
      extracted_text TEXT,
      media_summary_json TEXT,
      hash TEXT,
      created_at TEXT NOT NULL
    );
  `)
  db = drizzleBunSqlite(sqlite) as unknown as Database
})

afterEach(() => sqlite.close())

function seedSource(params: {
  id: string
  tenantId?: string
  batchId?: string
  kind: 'text' | 'file' | 'asset'
  expiresAt: string
  r2ObjectKey?: string
  extractedText?: string
  purgedAt?: string
  audit?: Record<string, unknown>
}): void {
  sqlite
    .query(
      `INSERT INTO ai_import_sources
         (id, batch_id, tenant_id, kind, expires_at, purged_at, r2_object_key, extracted_text,
          purge_audit_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.id,
      params.batchId ?? 'batch-1',
      params.tenantId ?? TENANT,
      params.kind,
      params.expiresAt,
      params.purgedAt ?? null,
      params.r2ObjectKey ?? null,
      params.extractedText ?? null,
      params.audit ? JSON.stringify(params.audit) : null,
      new Date(NOW).toISOString()
    )
}

function rowById(id: string) {
  const row = sqlite
    .query('SELECT purged_at, purge_audit_json, extracted_text FROM ai_import_sources WHERE id = ?')
    .get(id) as { purged_at: string | null; purge_audit_json: string | null; extracted_text: string | null }
  return {
    purgedAt: row.purged_at,
    audit: row.purge_audit_json == null ? null : (JSON.parse(row.purge_audit_json) as Record<string, unknown>),
    extractedText: row.extracted_text,
  }
}

function mediaBinding() {
  const del = vi.fn(async (_key: string) => undefined)
  return { env: { MEDIA: { delete: del } } as unknown as Env, del }
}

describe('purgeExpiredSources', () => {
  it('deletes the R2 object of an expired file source and stamps the purge audit', async () => {
    const key = `${TENANT}/ai-imports/batch-1/src-1/upload.jpg`
    seedSource({ id: 'src-1', kind: 'file', expiresAt: EXPIRED, r2ObjectKey: key })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(del).toHaveBeenCalledWith(key)
    expect(result).toEqual({ purged: 1, failed: 0, wedged: 0, remaining: false, inconclusive: false })
    const row = rowById('src-1')
    expect(row.purgedAt).toBe(new Date(NOW).toISOString())
    expect(row.audit?.reason).toBe('retention_window_elapsed')
    expect(row.audit?.r2KeyDeleted).toBe(true)
  })

  it('clears extracted text for expired text sources without touching MEDIA', async () => {
    seedSource({
      id: 'src-text',
      kind: 'text',
      expiresAt: EXPIRED,
      extractedText: 'passport numbers and onboarding notes',
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.purged).toBe(1)
    expect(del).not.toHaveBeenCalled()
    const row = rowById('src-text')
    expect(row.extractedText).toBeNull()
    expect(row.audit?.contentCleared).toBe(true)
    expect(row.audit?.r2KeyDeleted).toBe(false)
  })

  it('leaves sources inside the retention window untouched', async () => {
    seedSource({
      id: 'src-fresh',
      kind: 'file',
      expiresAt: FUTURE,
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/src-fresh/x.png`,
      extractedText: 'still within retention',
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.purged).toBe(0)
    expect(del).not.toHaveBeenCalled()
    expect(rowById('src-fresh').purgedAt).toBeNull()
    expect(rowById('src-fresh').extractedText).toBe('still within retention')
  })

  it('never re-reads an already-purged source', async () => {
    seedSource({
      id: 'src-done',
      kind: 'file',
      expiresAt: EXPIRED,
      purgedAt: new Date(NOW - DAY).toISOString(),
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/src-done/x.png`,
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.purged).toBe(0)
    expect(del).not.toHaveBeenCalled()
  })

  it('does not stamp a purge whose R2 delete failed, and records the failed attempt', async () => {
    seedSource({
      id: 'src-err',
      kind: 'file',
      expiresAt: EXPIRED,
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/src-err/x.png`,
      extractedText: 'kept until the delete actually lands',
    })
    const env = {
      MEDIA: {
        delete: vi.fn(async () => {
          throw new Error('R2 unavailable')
        }),
      },
    } as unknown as Env

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.failed).toBe(1)
    expect(result.purged).toBe(0)
    const row = rowById('src-err')
    expect(row.purgedAt).toBeNull()
    expect(row.extractedText).toBe('kept until the delete actually lands')
    expect(row.audit?.reason).toBe('purge_attempt_failed')
    expect(row.audit?.lastFailureStage).toBe('media_delete')
    expect(row.audit?.purgeAttempts).toBe(1)
    expect(row.audit?.lastError).toContain('R2 unavailable')
  })

  it('counts a missing MEDIA binding as failed for file sources but still purges text sources', async () => {
    seedSource({
      id: 'src-file',
      kind: 'file',
      expiresAt: EXPIRED,
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/src-file/x.png`,
    })
    seedSource({ id: 'src-text', kind: 'text', expiresAt: EXPIRED, extractedText: 'notes' })

    const result = await aiImportService.purgeExpiredSources(db, undefined, { now: NOW })

    expect(result.purged).toBe(1)
    expect(result.failed).toBe(1)
    const fileRow = rowById('src-file')
    expect(fileRow.purgedAt).toBeNull()
    expect(fileRow.audit?.lastFailureStage).toBe('media_binding_missing')
    expect(fileRow.audit?.purgeAttempts).toBe(1)
    expect(rowById('src-text').purgedAt).not.toBeNull()
  })

  it('increments the prior attempt count recorded in the audit trail', async () => {
    seedSource({
      id: 'src-retry',
      kind: 'file',
      expiresAt: EXPIRED,
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/src-retry/x.png`,
      audit: { purgeAttempts: 4, lastAttemptAt: OLD_ATTEMPT },
    })

    const result = await aiImportService.purgeExpiredSources(db, undefined, { now: NOW })

    expect(result.failed).toBe(1)
    expect(rowById('src-retry').audit?.purgeAttempts).toBe(5)
  })

  it('scopes the sweep to one tenant and treats an empty tenant filter as matching nothing', async () => {
    seedSource({
      id: 'mine',
      kind: 'file',
      expiresAt: EXPIRED,
      r2ObjectKey: `${TENANT}/ai-imports/batch-1/mine/a.png`,
    })
    seedSource({
      id: 'theirs',
      tenantId: OTHER,
      batchId: 'batch-2',
      kind: 'file',
      expiresAt: EXPIRED,
      r2ObjectKey: `${OTHER}/ai-imports/batch-2/theirs/b.png`,
    })
    const { env, del } = mediaBinding()

    await aiImportService.purgeExpiredSources(db, env, { now: NOW, tenantId: TENANT })

    expect(del.mock.calls.map((c) => c[0])).toEqual([`${TENANT}/ai-imports/batch-1/mine/a.png`])
    expect(rowById('theirs').purgedAt).toBeNull()

    const emptyScope = await aiImportService.purgeExpiredSources(db, env, { now: NOW, tenantId: '' })
    expect(emptyScope.purged).toBe(0)
    expect(emptyScope.failed).toBe(0)
    expect(rowById('theirs').purgedAt).toBeNull()
  })

  it('bounds the sweep by limit and reports remaining work', async () => {
    for (let i = 0; i < 4; i++) {
      seedSource({ id: `many-${i}`, kind: 'text', expiresAt: EXPIRED })
    }
    const { env } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW, limit: 2 })

    expect(result.purged).toBe(2)
    expect(result.remaining).toBe(true)
    expect(rowById('many-2').purgedAt).toBeNull()
  })

  it('reports a wedged row whose attempt budget is spent inside the retry window', async () => {
    seedSource({
      id: 'src-wedged',
      kind: 'text',
      expiresAt: EXPIRED,
      extractedText: 'stuck',
      audit: { purgeAttempts: 5, lastAttemptAt: RECENT_ATTEMPT },
    })
    const { env } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.purged).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.wedged).toBe(1)
    expect(result.inconclusive).toBe(false)
    expect(rowById('src-wedged').purgedAt).toBeNull()
  })

  it('retries a budget-spent row once the retry window has opened', async () => {
    seedSource({
      id: 'src-retry-open',
      kind: 'text',
      expiresAt: EXPIRED,
      extractedText: 'second chance',
      audit: { purgeAttempts: 5, lastAttemptAt: OLD_ATTEMPT },
    })
    const { env } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources(db, env, { now: NOW })

    expect(result.purged).toBe(1)
    expect(result.wedged).toBe(0)
    expect(rowById('src-retry-open').extractedText).toBeNull()
  })

  it('reports inconclusive when the database cannot be read at all', async () => {
    const result = await aiImportService.purgeExpiredSources(
      {} as unknown as Database,
      undefined,
      { now: NOW }
    )

    expect(result).toEqual({
      purged: 0,
      failed: 0,
      remaining: false,
      wedged: 0,
      inconclusive: true,
    })
  })
})
