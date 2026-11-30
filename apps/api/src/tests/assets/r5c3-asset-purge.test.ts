import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { inArray } from 'drizzle-orm'
import { createMockR2 } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { assetVariants, assets, cacheTags } from '@/database/schema'
import type { Env } from '@/env'
import { assetsService } from '@/assets/assets.service'
import { buildAssetCacheTags } from '@/public/asset-cache-tags'
import { getMetric } from '@/observability/metrics'

const now = '2026-07-01T00:00:00.000Z'
const r2 = createMockR2()
const workerEnv: Partial<Env> = {
  ENVIRONMENT: 'development',
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  MEDIA: r2,
}

let harness: RealD1Harness
let db: Database
let purgeCalls: Array<{ url: string; init?: RequestInit }> = []
let restoreFetch: (() => void) | undefined

/** Tags the public asset response carries, in the helper's own grammar. */
function expectedTags(assetId: string, variants: string[]): string[] {
  const tags = new Set<string>()
  for (const raw of [
    buildAssetCacheTags(assetId),
    ...variants.map((variant) => buildAssetCacheTags(assetId, variant)),
  ]) {
    for (const tag of raw.split(',')) {
      if (tag) tags.add(tag)
    }
  }
  return [...tags].sort()
}

function purgeRequests() {
  return purgeCalls.filter((call) => call.url.includes('/purge_cache'))
}

async function purgeTags(): Promise<string[]> {
  const calls = purgeRequests()
  expect(calls.length).toBe(1)
  const body = JSON.parse(String(calls[0]?.init?.body)) as { tags: string[] }
  return body.tags.sort()
}

async function seedAsset(id: string, tenantId = 'acme', variants = ['thumb', 'wide']) {
  await db.insert(assets).values({
    id,
    tenantId,
    filename: `${id}.png`,
    mimeType: 'image/png',
    size: 128,
    originalKey: `${tenantId}/originals/${id}.png`,
    createdAt: now,
    updatedAt: now,
  })
  for (const variant of variants) {
    await db.insert(assetVariants).values({
      id: `${id}-${variant}`,
      assetId: id,
      variant,
      format: 'webp',
      objectKey: `${tenantId}/variants/${id}-${variant}.webp`,
      createdAt: now,
    })
  }
}

async function seedTagRows(assetId: string) {
  const tags = expectedTags(assetId, ['thumb', 'wide'])
  await db.insert(cacheTags).values(
    tags.map((tag, index) => ({
      id: `${assetId}-row-${index}`,
      tag,
      snapshotKey: `acme:asset:${tag}`,
      createdAt: now,
      tenantId: 'acme',
    }))
  )
  return tags
}

async function remainingTagRows(assetId: string) {
  const rows = await db
    .select()
    .from(cacheTags)
    .where(inArray(cacheTags.tag, expectedTags(assetId, ['thumb', 'wide'])))
    .all()
  return rows
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  workerEnv.DB = harness.db
  workerEnv.CF_API_TOKEN = 'cf-token'
  workerEnv.CLOUDFLARE_ZONE_ID = 'zone123'
  purgeCalls = []
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
    ((input: unknown, init?: RequestInit) => {
      purgeCalls.push({ url: String(input), init })
      return Promise.resolve(new Response('{"success":true}'))
    }) as unknown as typeof fetch
  )
  restoreFetch = () => spy.mockRestore()
})

afterEach(() => {
  restoreFetch?.()
  delete workerEnv.CF_API_TOKEN
  delete workerEnv.CLOUDFLARE_ZONE_ID
  harness?.close()
})

describe('asset delete purges the immutable asset tag family', () => {
  it('hard delete purges exactly the buildAssetCacheTags output and drops the tag rows', async () => {
    await seedAsset('a1')
    await seedTagRows('a1')

    const result = await assetsService.hardDelete(db, r2, ['a1'], 'acme', workerEnv as Env)

    expect(result.deletedIds).toEqual(['a1'])
    expect(await purgeTags()).toEqual(expectedTags('a1', ['thumb', 'wide']))
    expect(await remainingTagRows('a1')).toEqual([])
  })

  it('soft delete purges too, since the row is no longer servable', async () => {
    await seedAsset('a2')
    await seedTagRows('a2')

    const result = await assetsService.deleteMany(db, r2, ['a2'], 'acme', workerEnv as Env)

    expect(result.deletedIds).toEqual(['a2'])
    expect(await purgeTags()).toEqual(expectedTags('a2', ['thumb', 'wide']))
    expect(await remainingTagRows('a2')).toEqual([])
  })

  it('never purges another asset id', async () => {
    await seedAsset('a3')
    await seedAsset('other')
    await seedTagRows('a3')
    const otherTags = await seedTagRows('other')

    const result = await assetsService.hardDelete(db, r2, ['a3'], 'acme', workerEnv as Env)

    expect(result.deletedIds).toEqual(['a3'])
    const purged = await purgeTags()
    expect(purged).not.toContain(`asset:other`)
    expect(purged).not.toContain('asset-variant:other:thumb')
    const surviving = await db
      .select()
      .from(cacheTags)
      .where(inArray(cacheTags.tag, otherTags))
      .all()
    expect(surviving.length).toBe(otherTags.length)
  })

  it('still deletes with no CDN credentials configured, and says so loudly', async () => {
    await seedAsset('a4')
    await seedTagRows('a4')
    delete workerEnv.CF_API_TOKEN
    delete workerEnv.CLOUDFLARE_ZONE_ID

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await assetsService.hardDelete(db, r2, ['a4'], 'acme', workerEnv as Env)

    expect(result.deletedIds).toEqual(['a4'])
    expect(purgeRequests()).toEqual([])
    const logged = warnSpy.mock.calls
      .map((call) => {
        try {
          return JSON.parse(String(call[0])) as { message?: string; path?: string }
        } catch {
          return null
        }
      })
      .filter(Boolean)
    const skipped = logged.find((entry) => entry?.message === 'cdn_purge_skipped')
    expect(skipped).toBeDefined()
    expect(skipped?.path).toBe('asset_hard_delete')
    expect(getMetric('cdn_purge_skipped_total', {
      reason: 'missing_cf_api_token_and_zone_id',
      path: 'asset_hard_delete',
    })).toBeGreaterThan(0)

    warnSpy.mockRestore()
  })
})
