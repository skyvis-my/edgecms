import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const state: {
  workerEnv: Record<string, string | undefined>
  tenantCtx: { tenant: { id: string; slug: string } } | undefined
} = {
  workerEnv: {},
  tenantCtx: undefined,
}

const kvService = {
  getCurrentVersion: vi.fn(),
  getVersionedKey: vi.fn(),
  getSnapshot: vi.fn(),
  putSnapshot: vi.fn(),
}
const snapshotService = {
  generateListSnapshot: vi.fn(),
  generateEntrySnapshot: vi.fn(),
  generateCacheTags: vi.fn(),
  storeCacheTags: vi.fn(),
}
const publicRepository = {
  findCollectionBySlug: vi.fn(),
  findFirstVisibleEntryForCollection: vi.fn(),
}
const computeDynamicTTL = vi.fn()
const assetsService = {
  getPublicVariant: vi.fn(),
  resolvePublicVariant: vi.fn(),
}

vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: state.workerEnv,
    tenantCtx: state.tenantCtx,
    db: {},
    kv: {},
    r2: {},
  })),
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive({ status }: { status: (code: number) => unknown }) {
        if (!state.tenantCtx) return status(401) as never
        return { user: { id: 'u1', role: 'editor' }, session: {} }
      },
    },
  }),
}))
vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/public/public.repository', () => ({ publicRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))
vi.mock('@/assets/assets.service', () => ({ assetsService }))

const { publicController } = await import(`./public.controller?bypass=${Date.now()}`)

const app = new Elysia().use(publicController)

function get(path: string, init?: RequestInit) {
  return app.handle(new Request(`http://localhost${path}`, init))
}

beforeEach(() => {
  vi.clearAllMocks()
  state.workerEnv = { PREVIEW_SECRET: 'test-preview-secret' }
  state.tenantCtx = { tenant: { id: 't1', slug: 'acme' } }
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue({ entries: [] })
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'locale:en'])
  publicRepository.findCollectionBySlug.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    singleton: false,
    searchFields: null,
  })
})

describe('public locale query parameter cannot multiply the cache-key namespace', () => {
  it('accepts well-formed BCP 47 tags and keys the snapshot by them', async () => {
    const res = await get('/api/public/posts?locale=zh-CN')

    expect(res.status).toBe(200)
    expect(kvService.getCurrentVersion).toHaveBeenCalledWith({}, 'posts', 'zh-CN', 't1')
    const baseKey = kvService.getVersionedKey.mock.calls[0]?.[0] as string
    expect(baseKey).toContain('snapshot:posts:zh-CN:list')
    expect((res.headers.get('cache-tag') ?? '').split(',')).toContain('locale:zh-CN')
  })

  it('falls back to the default locale when the parameter is absent', async () => {
    const res = await get('/api/public/posts')

    expect(res.status).toBe(200)
    expect(kvService.getCurrentVersion).toHaveBeenCalledWith({}, 'posts', 'en', 't1')
  })

  it.each([
    ['uppercase escape hatch', 'EN'],
    ['underscore separator', 'en_US'],
    ['key separator injected into the locale', 'en:snapshot:posts'],
    ['path traversal shaped value', '../../../../etc/passwd'],
    ['overlong value', 'a'.repeat(200)],
    ['wildcard cardinality flood', '*'],
  ])('rejects %s before any cache key is derived', async (_label, locale) => {
    const res = await get(`/api/public/posts?locale=${encodeURIComponent(locale)}`)

    expect(res.status).toBe(400)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('cdn-cache-control')).toBe('no-store')
    // The whole point: an invalid locale must never reach KV or the tag index.
    expect(kvService.getCurrentVersion).not.toHaveBeenCalled()
    expect(kvService.getSnapshot).not.toHaveBeenCalled()
    expect(kvService.putSnapshot).not.toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).not.toHaveBeenCalled()
    expect(await res.json()).toEqual({ error: 'Invalid locale parameter' })
  })

  it('treats a whitespace-only locale as absent instead of keying on the raw value', async () => {
    const res = await get('/api/public/posts?locale=%20%20')

    expect(res.status).toBe(200)
    expect(kvService.getCurrentVersion).toHaveBeenCalledWith({}, 'posts', 'en', 't1')
    const baseKey = kvService.getVersionedKey.mock.calls[0]?.[0] as string
    expect(baseKey).toContain('snapshot:posts:en:list')
  })

  it('a cardinality flood of junk locales produces zero cache writes', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => get(`/api/public/posts?locale=flood-${i}`))
    )

    expect(results.every((r) => r.status === 400)).toBe(true)
    expect(kvService.getCurrentVersion).not.toHaveBeenCalled()
    expect(kvService.putSnapshot).not.toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).not.toHaveBeenCalled()
  })

  it('rejects junk locales on the entry route too', async () => {
    const res = await get('/api/public/posts/hello-world?locale=%2A%3Bx%3D1')

    expect(res.status).toBe(400)
    expect(kvService.getSnapshot).not.toHaveBeenCalled()
  })

  it('rejects junk locales on the singleton route too', async () => {
    const res = await get('/api/public/singleton/settings?locale=EN')

    expect(res.status).toBe(400)
    expect(kvService.getSnapshot).not.toHaveBeenCalled()
  })
})

describe('explicit-format asset route declares a type it can justify', () => {
  it('keeps the stored content type when the object carries metadata', async () => {
    assetsService.getPublicVariant.mockResolvedValue({
      object: { body: 'img', httpMetadata: { contentType: 'image/webp' } },
    })

    const res = await get('/api/public/assets/a1/thumbnail/webp')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
  })

  it('maps a known format when the object has no stored content type', async () => {
    assetsService.getPublicVariant.mockResolvedValue({ object: { body: 'img' } })

    const res = await get('/api/public/assets/a1/thumbnail/avif')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/avif')
  })

  it('never echoes an unvalidated URL format segment as an image type', async () => {
    assetsService.getPublicVariant.mockResolvedValue({ object: { body: 'img' } })

    const res = await get('/api/public/assets/a1/thumbnail/not-an-image-type')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).not.toBe('image/not-an-image-type')
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
  })

  it('tags the year-immutable explicit-format response for purge', async () => {
    assetsService.getPublicVariant.mockResolvedValue({
      object: { body: 'img', httpMetadata: { contentType: 'image/webp' } },
    })

    const res = await get('/api/public/assets/a1/thumbnail/webp')

    expect(res.headers.get('cache-control')).toContain('immutable')
    expect((res.headers.get('cache-tag') ?? '').split(',')).toContain('asset:a1')
  })
})
