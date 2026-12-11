import { describe, expect, it, vi } from 'bun:test'
import { Elysia, t } from 'elysia'
import { createAuditTestDb } from './audit-test-db'

const { db } = createAuditTestDb()

vi.mock('cloudflare:workers', () => ({ env: { DB: {} } }))
vi.mock('@/database/db', () => ({ createDb: () => db }))

// Drive resolveActorId through all three branches via request headers:
// cached fast-path actor, session lookup, session lookup failure.
vi.mock('@/tenants/tenant-cache', () => ({
  getCachedFastActor: (request: Request) => {
    const id = request.headers.get('x-cached-actor')
    return id ? { actor: { actorId: id }, tenantSlug: undefined } : undefined
  },
  getCachedTenant: (request: Request, slug: string) => {
    const id = request.headers.get('x-cached-tenant')
    return id ? Promise.resolve({ id, slug }) : undefined
  },
}))
vi.mock('@/auth/rbac', () => ({
  resolveActorSessionDetails: async (request: Request) => {
    if (request.headers.get('x-actor-error')) throw new Error('auth backend down')
    const id = request.headers.get('x-actor-id')
    return { actorId: id === 'anon' ? null : (id ?? 'admin-1') }
  },
}))
vi.mock('@/tenants/tenants.service', () => ({
  tenantsService: {
    findByIdOrSlug: async (_db: unknown, slug: string) =>
      slug === 'missing'
        ? { success: false, error: { code: 'NOT_FOUND', message: 'nope' } }
        : { success: true, data: { id: `id-${slug}`, slug } },
  },
}))

const { auditTrailPlugin, classifyAdminAuditRequest, extractRouteParams } = (await import(`../../audit/audit-trail.plugin`)) as any
const { auditRepository } = ((await import('@/audit/audit.repository')) as any) as any

const app = new Elysia()
  .use(auditTrailPlugin)
  // tenant-scoped mutations (roles is in AUDITED_AREAS, not self-recorded)
  .post('/api/tenants/:tenantSlug/api/admin/roles', () => ({ ok: true }))
  // super-admin membership grant: :userId must become the target, not metadata
  .post('/api/tenants/:tenantSlug/api/admin/users/:userId/roles', () => ({ ok: true }))
  // validation failure surface (missing required `url`)
  .post('/api/tenants/:tenantSlug/api/admin/webhooks', { body: t.Object({ url: t.String() }) }, () => ({
    ok: true,
  }))
  // unhandled error (thrown, no explicit status) -> 500
  .post('/api/admin/tenants', () => {
    throw new Error('boom')
  })
  // explicit 409 set before throwing -> uses ctx.set.status
  .put('/api/admin/settings/:key', ({ set }: { set: { status?: unknown } }) => {
    set.status = 409
    throw new Error('conflict')
  })
// No DELETE route is registered for /api/admin/users/:id -> Elysia NOT_FOUND.

function call(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body } : {}),
    })
  )
}

async function eventsIn(scope: string) {
  return auditRepository.listPage(db, scope, 0, 50)
}

describe('classifyAdminAuditRequest', () => {
  it('percent-decodes tenant slugs and falls back to the raw value on malformed input', () => {
    expect(classifyAdminAuditRequest('/api/tenants/a%20c/api/admin/roles', 'POST')?.scope).toEqual({
      tenantSlug: 'a c',
    })
    // decodeURIComponent('%ZZ') throws -> safeDecode returns the input unchanged
    expect(classifyAdminAuditRequest('/api/tenants/%ZZ/api/admin/roles', 'POST')?.scope).toEqual({
      tenantSlug: '%ZZ',
    })
  })

  it('applies the audited-area and HTTP-method rules', () => {
    // content routes and unknown areas are never audited
    expect(classifyAdminAuditRequest('/api/tenants/acme/api/admin/commands', 'POST')).toBeNull()
    expect(classifyAdminAuditRequest('/api/admin/nope', 'POST')).toBeNull()
    // non-audit areas are only audited for mutating methods
    expect(classifyAdminAuditRequest('/api/admin/roles', 'GET')).toBeNull()
    // global-scope non-membership -> super_admin; tenant-scope -> settings
    expect(classifyAdminAuditRequest('/api/admin/collections', 'POST')?.category).toBe('super_admin')
    expect(classifyAdminAuditRequest('/api/tenants/acme/api/admin/collections', 'POST')?.category).toBe('settings')
    // the audit area is the inverse: GET reads only, mutating calls are skipped
    expect(classifyAdminAuditRequest('/api/admin/audit/export', 'GET')?.category).toBe('audit')
    expect(classifyAdminAuditRequest('/api/admin/audit/export', 'POST')).toBeNull()
  })

  it('skips self-recorded areas but audits their non-self-recorded siblings', () => {
    expect(classifyAdminAuditRequest('/api/admin/users/u1/data-export', 'POST')).toBeNull()
    expect(classifyAdminAuditRequest('/api/tenants/acme/api/admin/settings/ai', 'PUT')).toBeNull()
    expect(classifyAdminAuditRequest('/api/admin/users/u1', 'PUT')?.category).toBe('rbac')
    expect(classifyAdminAuditRequest('/api/admin/settings/theme', 'PUT')?.category).toBe('super_admin')
  })
})

describe('extractRouteParams', () => {
  it('returns an empty object when there is no route template or no params', () => {
    expect(extractRouteParams(undefined, '/api/admin/roles')).toEqual({})
    expect(extractRouteParams('/api/admin/roles', '/api/admin/roles')).toEqual({})
  })

  it('maps only matching named segments and tolerates a short pathname', () => {
    expect(
      extractRouteParams('/api/admin/tenants/:tenantSlug/users/:userId', '/api/admin/tenants/acme/users/u%201')
    ).toEqual({ tenantSlug: 'acme', userId: 'u 1' })
    // pathname has no value for :userId -> key omitted
    expect(extractRouteParams('/api/admin/tenants/:tenantSlug/users/:userId', '/api/admin/tenants/acme')).toEqual(
      { tenantSlug: 'acme' }
    )
  })
})

describe('auditTrailPlugin scope + actor resolution', () => {
  it('resolves tenant scope from the DB and the actor from the session on a plain mutation', async () => {
    await call('POST', '/api/tenants/scope-acme/api/admin/roles')
    const events = await eventsIn('id-scope-acme')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      action: 'admin.roles.post',
      category: 'rbac',
      outcome: 'success',
      actorId: 'admin-1',
      targetType: 'roles',
      targetId: null,
    })
    expect(events[0]!.metadata).toMatchObject({ method: 'POST', tenantSlug: 'scope-acme' })
    expect(typeof events[0]!.metadata.status).toBe('number')
  })

  it('prefers the cached tenant and cached fast-path actor over DB/session lookups', async () => {
    await call('POST', '/api/tenants/scope-acme/api/admin/roles', {
      'x-cached-tenant': 'cached-77',
      'x-cached-actor': 'fast-9',
    })
    const events = await eventsIn('cached-77')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ action: 'admin.roles.post', actorId: 'fast-9' })
    // the session resolver was never consulted (no x-actor-error and cached actor wins)
    expect((await eventsIn('id-scope-acme')).find((e: any) => e.actorId === 'fast-9')).toBeUndefined()
  })

  it('falls back to the global scope when the tenant cannot be resolved', async () => {
    const before = (await eventsIn('global')).filter((e: any) => e.action === 'admin.roles.post').length
    await call('POST', '/api/tenants/missing/api/admin/roles')
    const after = (await eventsIn('global')).filter((e: any) => e.action === 'admin.roles.post')
    expect(after).toHaveLength(before + 1)
    expect(after[after.length - 1]).toMatchObject({ scope: 'global', outcome: 'success' })
  })

  it('records a null actor when the session lookup throws', async () => {
    await call('POST', '/api/tenants/scope-err/api/admin/roles', { 'x-actor-error': '1' })
    const events = await eventsIn('id-scope-err')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ action: 'admin.roles.post', actorId: null, outcome: 'success' })
  })

  it('uses :userId as the target and keeps it out of metadata', async () => {
    await call('POST', '/api/tenants/scope-acme/api/admin/users/u5/roles')
    const [event] = await eventsIn('id-scope-acme')
    const membership = (await eventsIn('id-scope-acme')).find((e: any) => e.action === 'admin.users.post')!
    expect(event).toBeDefined()
    expect(membership).toMatchObject({ category: 'rbac', targetType: 'user', targetId: 'u5' })
    expect(membership.metadata).toMatchObject({ tenantSlug: 'scope-acme' })
    expect(JSON.stringify(membership.metadata)).not.toContain('u5')
  })
})

describe('auditTrailPlugin error status mapping', () => {
  it('records validation, not-found, explicit-status and thrown failures with their resolved status', async () => {
    await call('POST', '/api/tenants/val-acme/api/admin/webhooks', {}, '{}')
    await call('DELETE', '/api/admin/users/gone')
    await call('PUT', '/api/admin/settings/notify')
    await call('POST', '/api/admin/tenants')

    const [validation] = await eventsIn('id-val-acme')
    expect(validation).toMatchObject({ action: 'admin.webhooks.post', category: 'settings', outcome: 'failure' })
    expect(validation!.metadata.status).toBe(422)

    const globalEvents = await eventsIn('global')
    // onError has no matched route template, so :id is not extracted -> target falls back to the area
    const notFound = globalEvents.find((e: any) => e.action === 'admin.users.delete')!
    expect(notFound).toMatchObject({ category: 'rbac', outcome: 'failure', targetType: 'users', targetId: null })
    expect(notFound.metadata).toMatchObject({ status: 404, route: '/api/admin/users/gone' })

    const conflict = globalEvents.find((e: any) => e.action === 'admin.settings.put')!
    expect(conflict.outcome).toBe('failure')
    expect(conflict.metadata.status).toBe(409)

    const thrown = globalEvents.find((e: any) => e.action === 'admin.tenants.post')!
    expect(thrown).toMatchObject({ category: 'super_admin', outcome: 'failure' })
    expect(thrown.metadata.status).toBe(500)
  })
})
