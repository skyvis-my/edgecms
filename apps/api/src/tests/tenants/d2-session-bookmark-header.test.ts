import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Elysia } from 'elysia'
import { setCachedFastActor } from '@/tenants/tenant-cache'
import type { TenantContext } from '@/tenants/tenant-context'

const withSession = mock(() => ({ __session: true }))
const workerEnv = {
  DB: { prepare: () => ({}), withSession } as unknown as D1Database,
  CACHE: {} as unknown as KVNamespace,
  MEDIA: {} as unknown as R2Bucket,
}

mock.module('cloudflare:workers', () => ({ env: workerEnv }))

const { withTenantBindings } = await import('@/tenants/with-tenant-bindings')

const TENANT_CTX: TenantContext = {
  tenant: {
    id: 'tenant-acme',
    slug: 'acme',
    name: 'Acme',
    status: 'active',
    mediaUploadMaxBytes: 1024,
    mediaUploadMaxDimension: 1024,
    mediaAllowedMimeTypes: [],
  },
  resources: { mode: 'shared' },
}

/** Well-formed bookmark: long, base64-shaped, opaque — what D1 actually hands back. */
const VALID_BOOKMARK = 'Q'.repeat(180) + '='

type Harness = { status: number; body: unknown }

async function handle(opts: {
  tenantScoped: boolean
  authenticated: boolean
  headers?: Record<string, string>
}): Promise<Harness> {
  const group = new Elysia()
  if (opts.tenantScoped) {
    group.derive(() => ({ tenant: TENANT_CTX }))
  }
  if (opts.authenticated) {
    group.onBeforeHandle(({ request }) => {
      setCachedFastActor(request, { actorId: 'actor-1', tenantId: 'tenant-acme' }, 'acme')
    })
  }
  const app = group
    .use(withTenantBindings)
    .get('/probe', ({ db }) => ({ ok: !!db }))
    .compile()

  const response = await app.handle(
    new Request('http://localhost/probe', { headers: opts.headers })
  )
  return { status: response.status, body: await response.json().catch(() => null) }
}

describe('d2: caller-supplied D1 session bookmark header', () => {
  beforeEach(() => {
    withSession.mockClear()
  })

  it('ignores the header on an anonymous, non-tenant-scoped request', async () => {
    const result = await handle({
      tenantScoped: false,
      authenticated: false,
      headers: { 'x-d1-session': VALID_BOOKMARK },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })

  it('ignores the header when the request is tenant-scoped but not authenticated', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: false,
      headers: { 'x-session-bookmark': VALID_BOOKMARK },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })

  it('honours a well-formed bookmark for an authenticated tenant-scoped request', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: true,
      headers: { 'x-d1-session': VALID_BOOKMARK },
    })

    expect(withSession).toHaveBeenCalledTimes(1)
    expect(withSession).toHaveBeenCalledWith(VALID_BOOKMARK)
    expect(result.status).toBe(200)
  })

  it('ignores an over-long bookmark instead of poisoning every statement', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: true,
      headers: { 'x-d1-session': 'A'.repeat(20_000) },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })

  it('ignores a value whose shape is not a D1 bookmark', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: true,
      headers: { 'x-d1-session': '!'.repeat(40) },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })

  it('ignores a bookmark carrying embedded whitespace', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: true,
      headers: { 'x-d1-session': `${VALID_BOOKMARK} ${VALID_BOOKMARK}` },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })

  it('ignores a junk-short bookmark rather than handing it to D1', async () => {
    const result = await handle({
      tenantScoped: true,
      authenticated: true,
      headers: { 'x-d1-session': 'zz' },
    })

    expect(withSession).not.toHaveBeenCalled()
    expect(result.status).toBe(200)
  })
})
