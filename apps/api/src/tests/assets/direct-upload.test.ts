import { describe, expect, it } from 'bun:test'
import {
  assetsService,
  clearDirectUploadIntent,
  readDirectUploadIntent,
} from '../../assets/assets.service'

describe('Domain 3: Direct-to-R2 Upload Ingestion', () => {
  it('creates presigned upload intent with correct metadata and headers', async () => {
    const intent = await assetsService.createDirectUploadIntent(
      {
        filename: 'large-video.mp4',
        mimeType: 'video/mp4',
        size: 500 * 1024 * 1024, // 500MB
      },
      'tenant-alpha'
    )

    expect(intent.assetId).toBeDefined()
    // R5 P1 #9: canonical key has no extension (the PUT route derives it
    // from tenant+assetId only, never seeing the filename).
    expect(intent.objectKey).toBe(`tenant-alpha/${intent.assetId}/original`)
    expect(intent.headers['Content-Type']).toBe('video/mp4')
    expect(intent.headers['x-amz-meta-tenant']).toBe('tenant-alpha')
    expect(intent.headers['x-amz-meta-asset-id']).toBe(intent.assetId)
    expect(intent.uploadUrl).toBe(`/api/admin/assets/direct-upload/${intent.assetId}`)
    // R42 PE-140: with a tenant slug the URL must carry the /api segment
    // of the real mount (/api/tenants/:slug/api/admin/assets/...).
    const scopedIntent = await assetsService.createDirectUploadIntent(
      { filename: 'large-video.mp4', mimeType: 'video/mp4', size: 1024 },
      'tenant-alpha',
      undefined,
      undefined,
      'acme'
    )
    expect(scopedIntent.uploadUrl).toBe(
      `/api/tenants/acme/api/admin/assets/direct-upload/${scopedIntent.assetId}`
    )
    expect(new Date(intent.expiresAt).getTime()).toBeGreaterThan(Date.now())
  })

  // R14 P1-11: intents are durable KV records binding tenant+mime+size.
  it('records the intent in KV scoped to its tenant and clears on consume', async () => {
    const store = new Map<string, string>()
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
    } as unknown as KVNamespace

    const intent = await assetsService.createDirectUploadIntent(
      { filename: 'clip.mp4', mimeType: 'video/mp4', size: 1234 },
      'tenant-alpha',
      kv
    )

    expect(await readDirectUploadIntent(kv, 'tenant-alpha', intent.assetId)).toMatchObject({
      mimeType: 'video/mp4',
      size: 1234,
    })
    expect(await readDirectUploadIntent(kv, 'other-tenant', intent.assetId)).toBeNull()

    await clearDirectUploadIntent(kv, 'tenant-alpha', intent.assetId)
    expect(await readDirectUploadIntent(kv, 'tenant-alpha', intent.assetId)).toBeNull()
  })
})
