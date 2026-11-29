import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Database as BunSqlite } from 'bun:sqlite'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import type { Database } from '@/database/db'
import { assetsRepository } from './assets.repository'
import {
  ASSET_UPLOAD_TOTAL_BUDGET_MULTIPLIER,
  MAX_ASSET_VARIANTS,
  assetsService,
  gcSoftDeletedAssets,
} from './assets.service'
import { MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING } from './file-policy'

// Real repository + in-memory SQLite (same pattern as tenant-isolation
// tests). No vi.mock here: bun shares one mock registry per process, and
// mocking shared modules leaks into sibling suites.

const DDL = `
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  blurhash TEXT,
  created_by TEXT,
  original_key TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE asset_variants (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  variant TEXT NOT NULL,
  format TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  file_size INTEGER,
  object_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX asset_variants_asset_variant_format_unique
  ON asset_variants (asset_id, variant, format);
CREATE TABLE r2_gc_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'global',
  object_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL
);
`

function createTestDb(): Database {
  const sqlite = new BunSqlite(':memory:')
  sqlite.exec(DDL)
  return drizzleBunSqlite(sqlite) as unknown as Database
}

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

function pngBytes(size = 16): Uint8Array {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const out = new Uint8Array(Math.max(size, signature.length))
  out.set(signature)
  return out
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

describe('assetsService.upload hardening', () => {
  let db: Database
  const r2 = {
    put: vi.fn(async () => undefined),
    get: vi.fn(),
    delete: vi.fn(async () => undefined),
  } as unknown as R2Bucket

  beforeEach(() => {
    vi.clearAllMocks()
    db = createTestDb()
  })

  const upload = (input: Parameters<typeof assetsService.upload>[2], ...rest: unknown[]) =>
    (assetsService.upload as (...args: unknown[]) => Promise<unknown>)(db, r2, input, ...rest)

  it('rejects parameterized SVG MIME before any R2 write', async () => {
    await expect(
      upload({
        filename: 'icon.png',
        mimeType: 'image/svg+xml;charset=utf-8',
        contentBase64: b64(pngBytes()),
      })
    ).rejects.toThrow('Asset upload type is not allowed: image/svg+xml')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('rejects declared-image uploads whose magic bytes do not match', async () => {
    await expect(
      upload({
        filename: 'photo.png',
        mimeType: 'image/png',
        contentBase64: b64(jpegBytes()),
      })
    ).rejects.toThrow('Invalid image content: bytes do not match declared type image/png')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('accepts uploads whose magic bytes match the declared type', async () => {
    const result = (await upload({
      filename: 'photo.png',
      mimeType: 'image/png',
      contentBase64: b64(pngBytes()),
    })) as { id: string } | null
    expect(result?.id).toBeTruthy()
    const stored = await assetsRepository.findById(db, result!.id, 'global')
    expect(stored?.mimeType).toBe('image/png')
  })

  it('rejects variant content larger than the per-upload cap before any R2 write', async () => {
    const oversizedVariant = new Uint8Array(5 * 1024 * 1024 + 1)
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        variants: [
          { variant: 'thumbnail', format: 'webp', contentBase64: b64(oversizedVariant) },
        ],
      })
    ).rejects.toThrow('Asset upload exceeds maximum size of 5242880 bytes')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('rejects more than MAX_ASSET_VARIANTS variants', async () => {
    const variants = Array.from({ length: MAX_ASSET_VARIANTS + 1 }, (_, i) => ({
      variant: `v${i}`,
      format: 'webp',
    }))
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        variants,
      })
    ).rejects.toThrow(`Asset upload exceeds maximum variant count of ${MAX_ASSET_VARIANTS}`)
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('enforces a total request budget across original + variants', async () => {
    const cap = 1024
    const variants = Array.from({ length: 4 }, (_, i) => ({
      variant: `v${i}`,
      format: 'webp',
      width: 100,
      height: 100,
      contentBase64: b64(webpBytes(1000)),
    }))
    // 1000 original + 4 * 1000 variants = 5000 > 4 * 1024 budget, each part <= cap.
    await expect(
      upload(
        {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          contentBase64: b64(jpegBytes(1000)),
          variants,
        },
        't1',
        undefined,
        undefined,
        undefined,
        cap
      )
    ).rejects.toThrow(
      `Asset upload exceeds maximum size of ${cap * ASSET_UPLOAD_TOTAL_BUDGET_MULTIPLIER} bytes`
    )
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('enforces maxUploadDimension on the original', async () => {
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        width: 5000,
        height: 100,
      })
    ).rejects.toThrow('Asset upload exceeds maximum dimension of 2048 pixels (original width)')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('enforces maxUploadDimension on variants', async () => {
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        variants: [{ variant: 'thumb', format: 'webp', width: 100, height: 4000 }],
      })
    ).rejects.toThrow("Asset upload exceeds maximum dimension of 2048 pixels (variant 'thumb' height)")
  })

  it('validates client variants against the image-pipeline plan (PRD dimension caps)', async () => {
    // Original 3200x1600 with a 4096 cap plans thumbnail at longest edge 150.
    await expect(
      upload(
        {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          contentBase64: b64(jpegBytes()),
          width: 3200,
          height: 1600,
          variants: [
            {
              variant: 'thumbnail',
              format: 'webp',
              width: 300,
              height: 150,
              contentBase64: b64(webpBytes()),
            },
          ],
        },
        't1',
        undefined,
        undefined,
        undefined,
        5 * 1024 * 1024,
        4096
      )
    ).rejects.toThrow("Asset upload exceeds maximum dimension of 150 pixels (variant 'thumbnail')")

    // Within the planned cap (square thumbnails allowed) the upload succeeds.
    const result = (await upload(
      {
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        width: 3200,
        height: 1600,
        variants: [
          {
            variant: 'thumbnail',
            format: 'webp',
            width: 120,
            height: 120,
            contentBase64: b64(webpBytes()),
          },
        ],
      },
      't1',
      undefined,
      undefined,
      undefined,
      5 * 1024 * 1024,
      4096
    )) as { id: string; variants: Array<{ variant: string }> } | null
    expect(result?.variants.map((v) => v.variant)).toEqual(['thumbnail'])
    expect(r2.put).toHaveBeenCalledTimes(2)
  })

  it('rejects variant formats outside the key allowlist before any R2 write', async () => {
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        variants: [
          { variant: 'thumbnail', format: 'svg+xml', contentBase64: b64(webpBytes()) },
        ],
      })
    ).rejects.toThrow('Invalid asset variant format')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('rejects variant content whose magic bytes do not match its format', async () => {
    await expect(
      upload({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        contentBase64: b64(jpegBytes()),
        variants: [
          { variant: 'thumbnail', format: 'webp', contentBase64: b64(jpegBytes()) },
        ],
      })
    ).rejects.toThrow('Invalid image content: bytes do not match declared type image/webp')
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('clamps caller-provided caps to the server hard ceiling', async () => {
    const oversized = new Uint8Array(MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING + 1)
    await expect(
      upload(
        {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          contentBase64: b64(oversized),
        },
        't1',
        undefined,
        undefined,
        undefined,
        100 * 1024 * 1024
      )
    ).rejects.toThrow(
      `Asset upload exceeds maximum size of ${MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING} bytes`
    )
    expect(r2.put).not.toHaveBeenCalled()
  })

  it('exposes gcSoftDeletedAssets as a standalone cron-friendly entry point', async () => {
    const result = await gcSoftDeletedAssets(db, r2, { tenantId: 't1' })
    expect(result).toEqual({ deletedIds: [], r2Failures: [] })
  })
})