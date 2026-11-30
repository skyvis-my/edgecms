/**
 * r3b-vector-teardown / D3 — AI-import source retention is written but never
 * enforced, and the R2 key interpolates a raw client filename.
 *
 * LIVE gaps in apps/api/src/ai/imports.service.ts:
 *  - :76-78  `expiresAt()` mints now+30d and it is written on every source
 *            (:237 text, :251 asset, :289 file). `grep -rn "expiresAt" src/ai/`
 *            shows NO reader: nothing queries on it, and the schema already
 *            ships the other half of the contract — `purged_at` and
 *            `purge_audit_json` (drizzle/migrations/0022_ai_import_suggestions.sql:30-32)
 *            are dead columns. So the retention promise is a lie: extracted
 *            text stays in D1 and the upload stays in R2 forever.
 *  - :266    `${tenantScope}/ai-imports/${batchId}/${sourceId}/${file.name}`
 *            interpolates an unvalidated client string into one R2 key
 *            component. The asset pipeline already sanitizes the same input
 *            (`r2-keys.ts:31`, `filename.replace(/[^a-zA-Z0-9._-]/g, '-')`);
 *            this path skipped it, so a name like `../../other/x.jpg` writes
 *            outside the intended `ai-imports/<batch>/<source>/` prefix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { aiImportService } from '../../ai/imports.service'
import type { AiImportBatch } from '../../ai/imports.repository'

vi.mock('../../ai/imports.repository', () => ({
  aiImportsRepository: {
    findBatch: vi.fn(),
    createSource: vi.fn(async (_db: unknown, row: Record<string, unknown>) => row),
    listSources: vi.fn(),
  },
}))

import { aiImportsRepository } from '../../ai/imports.repository'

const mockRepo = aiImportsRepository as unknown as {
  findBatch: ReturnType<typeof vi.fn>
  createSource: ReturnType<typeof vi.fn>
}

const TENANT = 'tenant-acme'
const OTHER = 'tenant-other'
const BATCH = 'batch-1'
const DAY = 24 * 60 * 60 * 1000

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  vi.clearAllMocks()
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

async function seedBatch(tenantId: string, id: string): Promise<void> {
  await harness.execute(
    `INSERT INTO ai_import_batches (id, tenant_id, created_by_user_id, status, intent, created_at, updated_at)
     VALUES (?, ?, 'user-1', 'draft', 'seed', ?, ?)`,
    [id, tenantId, new Date().toISOString(), new Date().toISOString()]
  )
}

async function seedSource(params: {
  id: string
  tenantId: string
  batchId: string
  kind: 'text' | 'file' | 'asset'
  expiresAt: string
  r2ObjectKey?: string
  extractedText?: string
  purgedAt?: string
}): Promise<void> {
  await harness.execute(
    `INSERT INTO ai_import_sources
       (id, batch_id, tenant_id, kind, expires_at, purged_at, r2_object_key, extracted_text,
        extraction_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
    [
      params.id,
      params.batchId,
      params.tenantId,
      params.kind,
      params.expiresAt,
      params.purgedAt ?? null,
      params.r2ObjectKey ?? null,
      params.extractedText ?? null,
      new Date().toISOString(),
    ]
  )
}

function mediaBinding() {
  const put = vi.fn(async (_key: string) => undefined)
  const del = vi.fn(async (_key: string) => undefined)
  return { env: { MEDIA: { put, delete: del } } as unknown as Env, put, del }
}

/** Everything still unpurged, as the ledger sees it. */
async function liveRows() {
  const r = await harness.execute(
    'SELECT id, purged_at, purge_audit_json, extracted_text FROM ai_import_sources WHERE purged_at IS NULL ORDER BY id'
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    audit: row[1] == null ? null : (JSON.parse(String(row[1])) as Record<string, unknown>),
    text: row[2] == null ? null : String(row[2]),
  }))
}

const expired = new Date(Date.now() - DAY).toISOString()
const future = new Date(Date.now() + 29 * DAY).toISOString()

describe('purgeExpiredSources: expiresAt must actually expire (D3a)', () => {
  it('exists as a service operation (today nothing reads expiresAt at all)', () => {
    expect(typeof (aiImportService as unknown as Record<string, unknown>).purgeExpiredSources).toBe(
      'function'
    )
  })

  it('deletes the R2 object of an expired file source and stamps the purge', async () => {
    await seedBatch(TENANT, BATCH)
    const key = `${TENANT}/ai-imports/${BATCH}/src-1/upload.jpg`
    await seedSource({
      id: 'src-1',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expired,
      r2ObjectKey: key,
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(del).toHaveBeenCalledWith(key)
    expect(result.purged).toBe(1)
    const [row] = await liveRows()
    expect(row).toBeUndefined()
  })

  it('records audit in the schema-provided purge_audit_json / purged_at columns', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-a',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expired,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-a/x.png`,
    })
    const { env } = mediaBinding()

    await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    const stamped = await harness.execute(
      'SELECT purged_at, purge_audit_json FROM ai_import_sources WHERE id = ?',
      ['src-a']
    )
    expect(stamped.rows[0]?.[0]).toBeTruthy()
    const audit = JSON.parse(String(stamped.rows[0]?.[1])) as Record<string, unknown>
    expect(audit.reason).toBe('retention_window_elapsed')
    expect(audit.r2KeyDeleted).toBe(true)
  })

  it('leaves a source inside the retention window untouched', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-fresh',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: future,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-fresh/x.png`,
      extractedText: 'still within retention',
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(del).not.toHaveBeenCalled()
    expect(result.purged).toBe(0)
    expect((await liveRows()).map((r) => r.id)).toContain('src-fresh')
  })

  it('is idempotent: an already-purged source is never re-read or re-deleted', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-done',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expired,
      purgedAt: new Date().toISOString(),
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-done/x.png`,
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(del).not.toHaveBeenCalled()
    expect(result.purged).toBe(0)
  })

  it('clears the D1-extracted text for text sources (no R2 object exists to free)', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-text',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'text',
      expiresAt: expired,
      extractedText: 'passport numbers and onboarding notes',
    })
    const { env, del } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(result.purged).toBe(1)
    expect(del).not.toHaveBeenCalled()
    const stamped = await harness.execute(
      'SELECT extracted_text, purge_audit_json FROM ai_import_sources WHERE id = ?',
      ['src-text']
    )
    expect(stamped.rows[0]?.[0]).toBeNull()
    expect(JSON.parse(String(stamped.rows[0]?.[1])).contentCleared).toBe(true)
  })

  it('does NOT stamp a purge whose R2 delete failed (a lost object must stay retryable)', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-err',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expired,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-err/x.png`,
      extractedText: 'kept until the delete actually lands',
    })
    const env = {
      MEDIA: { delete: vi.fn(async () => {
        throw new Error('R2 unavailable')
      }) },
    } as unknown as Env

    const result = await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(result.failed).toBe(1)
    expect(result.purged).toBe(0)
    expect((await liveRows()).map((r) => r.id)).toContain('src-err')
  })

  it('is tenant-scoped: one tenant sweep never purges another tenant objects', async () => {
    await seedBatch(TENANT, BATCH)
    await seedBatch(OTHER, 'batch-2')
    await seedSource({
      id: 'mine',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expired,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/mine/a.png`,
    })
    await seedSource({
      id: 'theirs',
      tenantId: OTHER,
      batchId: 'batch-2',
      kind: 'file',
      expiresAt: expired,
      r2ObjectKey: `${OTHER}/ai-imports/batch-2/theirs/b.png`,
    })
    const { env, del } = mediaBinding()

    await aiImportService.purgeExpiredSources!(db, env, { tenantId: TENANT })

    expect(del.mock.calls.map((c) => c[0])).toEqual([`${TENANT}/ai-imports/${BATCH}/mine/a.png`])
    expect((await liveRows()).map((r) => r.id)).toContain('theirs')
  })

  it('bounds the read so one sweep cannot fan out over the whole table', async () => {
    await seedBatch(TENANT, BATCH)
    for (let i = 0; i < 4; i++) {
      await seedSource({
        id: `many-${i}`,
        tenantId: TENANT,
        batchId: BATCH,
        kind: 'text',
        expiresAt: expired,
      })
    }
    const { env } = mediaBinding()

    const result = await aiImportService.purgeExpiredSources!(db, env, {
      tenantId: TENANT,
      limit: 2,
    })

    expect(result.purged).toBe(2)
    expect(result.remaining).toBe(true)
    expect(await liveRows()).toHaveLength(2)
  })
})

describe('addSource R2 key construction (D3b)', () => {
  const file = (name: string) =>
    new File([new Uint8Array([1, 2, 3])], name, { type: 'image/jpeg' })

  beforeEach(() => {
    mockRepo.findBatch.mockResolvedValue({ id: BATCH, tenantId: TENANT } as unknown as AiImportBatch)
  })

  async function keyFor(name: string): Promise<string> {
    const { env, put } = mediaBinding()
    await aiImportService.addSource(db, env, BATCH, { kind: 'file', file: file(name) }, TENANT)
    return String(put.mock.calls[0]?.[0])
  }

  it('keeps a traversal filename inside the intended key prefix', async () => {
    const key = await keyFor('../../tenant-other/secret.jpg')

    expect(key).toContain(`/ai-imports/${BATCH}/`)
    expect(key).not.toContain('..')
    expect(key.endsWith('secret.jpg')).toBe(true)
    expect(key.split('/').length).toBe(5)
  })

  it('strips path separators and control-ish characters from the name component', async () => {
    const key = await keyFor('weird\\name with spaces/$#(x).jpg')
    const name = key.split('/').pop()!

    expect(/^[a-zA-Z0-9._-]+$/.test(name)).toBe(true)
  })

  it('falls back to the source id for a name that sanitizes away to nothing', async () => {
    const key = await keyFor('...')
    const name = key.split('/').pop()!

    expect(name.length).toBeGreaterThan(0)
    expect(/^\.+$/.test(name)).toBe(false)
  })

  it('caps the name component so a client cannot mint a multi-KB key', async () => {
    const key = await keyFor(`${'a'.repeat(400)}.jpg`)

    expect(key.split('/').pop()!.length).toBeLessThanOrEqual(128)
  })
})
