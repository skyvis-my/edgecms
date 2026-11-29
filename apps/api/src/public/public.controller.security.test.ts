import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

// Mutable request-scoped state driven per test.
const state: {
  workerEnv: Record<string, string | undefined>
  tenantCtx: { tenant: { id: string; slug: string } } | undefined
  auth: { user: { id: string; role?: string; email?: string }; session: { role?: string } } | null
} = {
  workerEnv: {},
  tenantCtx: undefined,
  auth: null,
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
const assetsService = {
  getPublicVariant: vi.fn(),
  resolvePublicVariant: vi.fn(),
}
const computeDynamicTTL = vi.fn()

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
        if (!state.auth) return status(401) as never
        return state.auth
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
const { generatePreviewToken, verifyPreviewToken } = await import('./preview-token')

const app = new Elysia().use(publicController)

function post(path: string, body: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  state.workerEnv = { PREVIEW_SECRET: 'test-preview-secret' }
  state.tenantCtx = { tenant: { id: 't1', slug: 'acme' } }
  state.auth = { user: { id: 'u1', role: 'editor' }, session: {} }
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue(null)
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockImplementation(
    (collectionId: string, entryId?: string, locale?: string) => {
      const tags = [`collection:${collectionId}`]
      if (entryId) tags.push(`entry:${entryId}`)
      if (locale) tags.push(`locale:${locale}`)
      return tags
    }
  )
  publicRepository.findCollectionBySlug.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    singleton: false,
    searchFields: null,
  })
})

describe('POST /api/public/preview-token auth', () => {
  it('rejects unauthenticated requests with 401', async () => {
    state.auth = null
    const res = await post('/api/public/preview-token', { entrySlug: 'draft-post' })
    expect(res.status).toBe(401)
  })

  it('rejects viewer role with 403', async () => {
    state.auth = { user: { id: 'u1', role: 'viewer' }, session: {} }
    const res = await post('/api/public/preview-token', { entrySlug: 'draft-post' })
    expect(res.status).toBe(403)
  })

  it('mints a token for an editor using the authenticated tenant context', async () => {
    const res = await post('/api/public/preview-token', { entrySlug: 'draft-post' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { token: string; tenantSlug: string }
    expect(body.tenantSlug).toBe('acme')
    const verified = await verifyPreviewToken(body.token, 'test-preview-secret')
    expect(verified.valid).toBe(true)
  })

  it('fails with a clear 500 when no secret is configured (no literal fallback)', async () => {
    state.workerEnv = {}
    const res = await post('/api/public/preview-token', { entrySlug: 'draft-post' })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain('not configured')
  })

  it('rejects cross-tenant body tenantSlug for non-super-admins', async () => {
    const res = await post('/api/public/preview-token', { tenantSlug: 'other-tenant' })
    expect(res.status).toBe(403)
  })

  it('rejects body tenantSlug without tenant context for non-super-admins', async () => {
    state.tenantCtx = undefined
    const res = await post('/api/public/preview-token', { tenantSlug: 'other-tenant' })
    expect(res.status).toBe(403)
  })

  it('allows explicit cross-tenant minting for super admins', async () => {
    state.auth = { user: { id: 'u1', role: 'super_admin' }, session: {} }
    state.tenantCtx = undefined
    const res = await post('/api/public/preview-token', { tenantSlug: 'other-tenant' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tenantSlug: string }
    expect(body.tenantSlug).toBe('other-tenant')
  })

  it('accepts tenant owner role from the session', async () => {
    state.auth = { user: { id: 'u1', role: 'viewer' }, session: { role: 'owner' } }
    const res = await post('/api/public/preview-token', {})
    expect(res.status).toBe(200)
  })
})

describe('POST /api/public/preview-token/verify', () => {
  it('fails with a clear 500 when no secret is configured', async () => {
    state.workerEnv = {}
    const res = await post('/api/public/preview-token/verify', { token: 'x.y' })
    expect(res.status).toBe(500)
    const body = (await res.json()) as { valid: boolean; error: string }
    expect(body.valid).toBe(false)
    expect(body.error).toContain('not configured')
  })

  it('verifies a minted token without authentication (public consumption)', async () => {
    state.auth = null
    const minted = await generatePreviewToken({
      tenantSlug: 'acme',
      entrySlug: 'draft-post',
      secret: 'test-preview-secret',
    })
    const res = await post('/api/public/preview-token/verify', { token: minted.token })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { valid: boolean }
    expect(body.valid).toBe(true)
  })

  it('rejects a token signed with a different secret', async () => {
    const minted = await generatePreviewToken({
      tenantSlug: 'acme',
      secret: 'attacker-secret',
    })
    const res = await post('/api/public/preview-token/verify', { token: minted.token })
    expect(res.status).toBe(401)
  })
})

describe('GET /api/public/:collectionSlug cache path', () => {
  it('issues no collection D1 read on a KV hit', async () => {
    kvService.getSnapshot.mockResolvedValue({ entries: [] })
    const res = await app.handle(new Request('http://localhost/api/public/posts?locale=en'))
    expect(res.status).toBe(200)
    expect(publicRepository.findCollectionBySlug).not.toHaveBeenCalled()
    expect(res.headers.get('x-edgecms-cache')).toBe('hit')
  })

  it('emits dual slug+ID Cache-Tag on a miss', async () => {
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })
    const res = await app.handle(new Request('http://localhost/api/public/posts?locale=en'))
    expect(res.status).toBe(200)
    const cacheTag = res.headers.get('cache-tag') ?? ''
    expect(cacheTag.split(',')).toContain('collection:posts')
    expect(cacheTag.split(',')).toContain('collection:c1')
  })

  it('caps deep pagination so page * perPage <= 10000', async () => {
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })
    const res = await app.handle(
      new Request('http://localhost/api/public/posts?page=999999&perPage=100')
    )
    expect(res.status).toBe(200)
    const baseKey = kvService.getVersionedKey.mock.calls[0]?.[0] as string
    expect(baseKey).toContain(':list:100:100:')
  })
})

describe('GET /api/public/assets/:assetId/:variant/:format', () => {
  it('sets Vary on the immutable explicit-format response', async () => {
    assetsService.getPublicVariant.mockResolvedValue({
      object: { body: 'img', httpMetadata: { contentType: 'image/webp' } },
    })
    const res = await app.handle(
      new Request('http://localhost/api/public/assets/a1/thumbnail/webp')
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('vary')).toBe('Accept, x-edgecms-raw-image')
    expect(res.headers.get('cache-control')).toContain('immutable')
  })
})