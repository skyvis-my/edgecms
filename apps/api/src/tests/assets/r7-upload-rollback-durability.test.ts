/**
 * ROUND 7 — upload-rollback durability (assetsService.upload compensation).
 *
 * Defect: when the variant-upload phase (or the original D1 insert) fails,
 * `upload` best-effort r2.delete()s the orphaned keys and then removes the D1
 * asset row. `Promise.allSettled` swallows every individual r2.delete
 * rejection without counting it, the warn logs a COUNT and never the keys, and
 * once the asset row is gone nothing durable names the key any more — the file
 * itself states the outbox row is the only durable copy of an object key and
 * nothing in src/ ever calls r2.list. Any object whose inline delete failed is
 * therefore unreachable AND billed forever.
 *
 * Pinned fix (mirrors the hardDelete three-phase shape in the same file):
 *   a) enqueueKeys(db, tenantScope, keys) runs BEFORE the destructive row
 *      delete — the ledger intent, not the inline delete, is the guarantee;
 *   b) inline r2.delete stays as the optimization: success finalises the row
 *      'sent', a rejection leaves it 'pending' (attempts counted) for
 *      sweepR2GcOutbox to retry;
 *   c) the D1 asset row is still removed (the upload genuinely failed — the
 *      client must not see a half-created asset). No conflict: the KEY
 *      survives in the outbox even though the row does not;
 *   d) rollback events name the orphaned keys (bounded sample) and count the
 *      failures; when the enqueue itself is not durable a metric fires,
 *      because the log line is then the only record that remains.
 *
 * HONEST LIMIT (same blind spot hardDelete documents): an invocation aborted
 * between the awaits runs no catch block at all. The ordering in (a) is what
 * makes that window survivable, not the catch.
 *
 * Harness: assets.repository is mocked (the failure is injected at exactly the
 * right await) while the assets table AND the r2_gc_outbox ledger run on the
 * REAL SQLite D1 harness — "the key is durable" is row state, not a spy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { r2GcRepository } from '../../assets/r2-gc.repository'

vi.mock('../../assets/assets.repository', () => ({
  assetsRepository: {
    createAsset: vi.fn(),
    createVariants: vi.fn(),
    findById: vi.fn(),
  },
}))

import { assetsRepository } from '../../assets/assets.repository'

const { assetsService } = await import(`../../assets/assets.service`)

const mockRepo = assetsRepository as unknown as {
  createAsset: ReturnType<typeof vi.fn>
  createVariants: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
}

const TENANT = 'tenant-acme'

function jpegBytes(size = 16): Uint8Array {
  const out = new Uint8Array(size)
  out[0] = 0xff
  out[1] = 0xd8
  out[2] = 0xff
  out[3] = 0xe0
  return out
}

function webpBytes(size = 16): Uint8Array {
  const header = 'RIFF0000WEBPVP8 '
  const out = new Uint8Array(Math.max(size, header.length))
  for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i)
  return out
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

function uploadInput() {
  return {
    filename: 'photo.jpg',
    mimeType: 'image/jpeg',
    contentBase64: b64(jpegBytes()),
    variants: [
      {
        variant: 'thumbnail',
        format: 'webp',
        width: 120,
        height: 120,
        contentBase64: b64(webpBytes()),
      },
    ],
  }
}

let harness: RealD1Harness
let db: Database
let warnSpy: ReturnType<typeof vi.spyOn>
let seededAsset: { id: string; originalKey: string } | null

function stubR2(deleteImpl?: (key: string) => Promise<void>, putImpl?: (key: string) => Promise<void>) {
  return {
    put: vi.fn(async (key: string) => {
      if (putImpl) return putImpl(key)
      return undefined
    }),
    get: vi.fn(),
    delete: vi.fn(async (key: string) => {
      if (deleteImpl) return deleteImpl(key)
      return undefined
    }),
  } as unknown as R2Bucket
}

/** createAsset writes a REAL row so the rollback's row removal is observable. */
function seedCreateAsset() {
  mockRepo.createAsset.mockImplementation(async (_db: unknown, row: Record<string, unknown>) => {
    seededAsset = { id: String(row.id), originalKey: String(row.originalKey) }
    await harness.execute(
      `INSERT INTO assets (id, tenant_id, filename, mime_type, size, original_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.tenantId,
        row.filename,
        row.mimeType,
        row.size,
        row.originalKey,
        row.createdAt,
        row.updatedAt,
      ]
    )
    return row
  })
}

async function ledger(): Promise<
  Array<{ object_key: string; status: string; tenant_id: string; attempts: number }>
> {
  const r = await harness.execute(
    'SELECT object_key, status, tenant_id, attempts FROM r2_gc_outbox ORDER BY object_key'
  )
  return r.rows.map((row) => ({
    object_key: String(row[0]),
    status: String(row[1]),
    tenant_id: String(row[2]),
    attempts: Number(row[3]),
  }))
}

async function assetRowCount(id: string): Promise<number> {
  const r = await harness.execute('SELECT COUNT(*) FROM assets WHERE id = ?', [id])
  return Number(r.rows[0]?.[0] ?? 0)
}

function warnEvents(): Array<{ message?: string; [k: string]: unknown }> {
  return warnSpy.mock.calls.map((call: unknown[]) => {
    try {
      return JSON.parse(String(call[0])) as { message?: string }
    } catch {
      return {}
    }
  })
}

function putKeys(r2: R2Bucket): string[] {
  return (r2.put as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]))
}

function deleteKeys(r2: R2Bucket): string[] {
  return (r2.delete as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
    String(call[0])
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  resetMetrics()
  vi.clearAllMocks()
  seededAsset = null
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
  harness?.close()
})

describe('upload variant-phase rollback keeps the orphaned keys durable', () => {
  it('enqueues every orphan key when the inline r2.delete rejects, and still removes the D1 row', async () => {
    seedCreateAsset()
    mockRepo.createVariants.mockRejectedValueOnce(new Error('variant insert failed'))
    // The exact breakage: R2 is unavailable, every inline delete rejects, and
    // today the allSettled swallows them while the row delete destroys the
    // last durable copy of the keys.
    const r2 = stubR2(async () => {
      throw new Error('R2 unavailable')
    })

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'variant insert failed'
    )

    const putted = putKeys(r2)
    expect(putted).toHaveLength(2) // original + one variant
    const rows = await ledger()
    // Every uploaded key has a durable pending intent — sorted set equality.
    expect(rows.map((row) => row.object_key).sort()).toEqual([...putted].sort())
    expect(rows.every((row) => row.status === 'pending')).toBe(true)
    expect(rows.every((row) => row.tenant_id === TENANT)).toBe(true)
    // The failed inline delete is COUNTED at the row level, not swallowed:
    // markFailedByKey bumped attempts while leaving the row retryable.
    expect(rows.every((row) => row.attempts === 1)).toBe(true)
    // Invariant preserved: the client never sees the half-created asset row.
    expect(seededAsset).not.toBeNull()
    expect(await assetRowCount(seededAsset!.id)).toBe(0)
    // Inline deletes are still attempted (optimization, not removed).
    expect(deleteKeys(r2).sort()).toEqual([...putted].sort())
  })

  it('finalises intents as sent when the inline deletes succeed (outbox is the backstop)', async () => {
    seedCreateAsset()
    mockRepo.createVariants.mockRejectedValueOnce(new Error('variant insert failed'))
    const r2 = stubR2()

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'variant insert failed'
    )

    const rows = await ledger()
    expect(rows.map((row) => row.object_key).sort()).toEqual([...putKeys(r2)].sort())
    expect(rows.every((row) => row.status === 'sent')).toBe(true)
    expect(await assetRowCount(seededAsset!.id)).toBe(0)
  })

  it('names the orphaned keys in the rollback event and counts the failures', async () => {
    seedCreateAsset()
    mockRepo.createVariants.mockRejectedValueOnce(new Error('variant insert failed'))
    const r2 = stubR2(async () => {
      throw new Error('R2 unavailable')
    })

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'variant insert failed'
    )

    const event = warnEvents().find((e) => e.message === 'asset_variant_orphan_cleanup')
    expect(event).toBeDefined()
    const sampleKeys = (event as { sampleKeys?: unknown }).sampleKeys
    expect(Array.isArray(sampleKeys)).toBe(true)
    // The orphan set must be reconstructable from the log: the keys, not a count.
    expect((sampleKeys as string[]).sort()).toEqual([...putKeys(r2)].sort())
    expect((event as { r2Failures?: unknown }).r2Failures).toBe(2)
    expect(((event as { failedKeys?: string[] }).failedKeys as string[]).sort()).toEqual(
      [...putKeys(r2)].sort()
    )
    expect((event as { durable?: unknown }).durable).toBe(true)
  })

  it('reports the durable enqueue metric per rollback phase', async () => {
    seedCreateAsset()
    mockRepo.createVariants.mockRejectedValueOnce(new Error('variant insert failed'))
    const r2 = stubR2()

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow()

    expect(getMetric('asset_gc_rollback_enqueued_total', { phase: 'upload_variants' })).toBe(1)
  })

  it('falls back loudly when the ledger is unavailable: deletes still run, row still goes, metric fires', async () => {
    const enqueueSpy = vi.spyOn(r2GcRepository, 'enqueueKeys').mockResolvedValue(false)
    seedCreateAsset()
    mockRepo.createVariants.mockRejectedValueOnce(new Error('variant insert failed'))
    const r2 = stubR2()

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'variant insert failed'
    )

    // No durable copy exists — the log/metric is all that is left.
    expect(await ledger()).toHaveLength(0)
    expect(deleteKeys(r2)).toHaveLength(2)
    expect(await assetRowCount(seededAsset!.id)).toBe(0)
    const unavailable = warnEvents().find((e) => e.message === 'asset_gc_outbox_unavailable')
    expect(unavailable).toBeDefined()
    expect(Array.isArray((unavailable as { sampleKeys?: unknown }).sampleKeys)).toBe(true)
    expect(getMetric('asset_gc_outbox_unavailable_total', { reason: 'upload_rollback' })).toBe(1)
    expect(getMetric('asset_gc_rollback_enqueued_total', { phase: 'upload_variants' })).toBe(0)
    enqueueSpy.mockRestore()
  })
})

describe('upload original-phase rollback (createAsset failed) is durable too', () => {
  it('enqueues the original key when the inline delete rejects after a failed insert', async () => {
    mockRepo.createAsset.mockRejectedValueOnce(new Error('D1 insert failed'))
    const r2 = stubR2(async () => {
      throw new Error('R2 unavailable')
    })

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'D1 insert failed'
    )

    // The pre-put GC intent covers the original and its variant keys; the
    // rollback finalises that same intent row in place (no duplicate).
    const rows = await ledger()
    const original = rows.find((row) => row.object_key === putKeys(r2)[0])
    expect(original).toBeDefined()
    expect(original?.status).toBe('pending')
    expect(original?.tenant_id).toBe(TENANT)
    // The swallowed-failure alert name still fires and now names the key.
    const failed = warnEvents().find((e) => e.message === 'asset_orphan_cleanup_failed')
    expect(failed).toBeDefined()
    expect(((failed as { failedKeys?: string[] }).failedKeys as string[])).toEqual(putKeys(r2))
  })

  it('finalises the intent as sent when the inline delete succeeds', async () => {
    mockRepo.createAsset.mockRejectedValueOnce(new Error('D1 insert failed'))
    const r2 = stubR2()

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'D1 insert failed'
    )

    const rows = await ledger()
    const original = rows.find((row) => row.object_key === putKeys(r2)[0])
    expect(original).toBeDefined()
    expect(original?.status).toBe('sent')
    expect(getMetric('asset_gc_rollback_enqueued_total', { phase: 'upload_original' })).toBe(1)
  })

  it('never lets a compensation failure mask the original upload error', async () => {
    mockRepo.createAsset.mockRejectedValueOnce(new Error('D1 insert failed'))
    const r2 = stubR2(async () => {
      throw new Error('R2 unavailable')
    })
    const enqueueSpy = vi
      .spyOn(r2GcRepository, 'enqueueKeys')
      .mockRejectedValue(new Error('ledger write failed'))

    await expect(assetsService.upload(db, r2, uploadInput(), TENANT)).rejects.toThrow(
      'D1 insert failed'
    )

    // Enqueue threw → durable=false → loud fallback, but the caller still sees
    // the original error and the inline delete was still attempted.
    expect(getMetric('asset_gc_outbox_unavailable_total', { reason: 'upload_rollback' })).toBe(1)
    expect(deleteKeys(r2)).toEqual(putKeys(r2))
    enqueueSpy.mockRestore()
  })
})
