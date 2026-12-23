import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { getAuditDb, resolveAuditScopeAccess } from './audit-access'
import { auditService } from './audit.service'

const DEFAULT_EXPORT_LIMIT = 500

export const auditController = new Elysia({ prefix: '/api/admin/audit' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .get('/export', {
    auth: true,
    query: t.Object({
      after: t.Optional(t.Numeric({ minimum: 0 })),
      limit: t.Optional(t.Numeric({ minimum: 1, maximum: 1000 })),
      // PE-288 (SAAS parity): ndjson stream format with completeness headers.
      format: t.Optional(t.Union([t.Literal('json'), t.Literal('ndjson')])),
    }),
  }, async ({ user, tenantCtx, workerEnv, db, query, set }) => {
    const auditDb = getAuditDb(workerEnv, db)
    const access = await resolveAuditScopeAccess({ user, tenantCtx, workerEnv, db: auditDb })
    if (!access.allowed) {
      set.status = access.status
      return createErrorEnvelope(access.code, access.message)
    }
    const page = await auditService.exportPage(
      auditDb,
      access.scope,
      query.after ?? 0,
      query.limit ?? DEFAULT_EXPORT_LIMIT
    )
    set.headers['cache-control'] = 'no-store'
    if (query.format === 'ndjson') {
      set.headers['content-type'] = 'application/x-ndjson; charset=utf-8'
      if (page.nextCursor != null) {
        set.headers['x-edgecms-audit-next-after'] = String(page.nextCursor)
      }
      set.headers['x-edgecms-audit-has-more'] = page.nextCursor != null ? '1' : '0'
      if (page.head?.hash) set.headers['x-edgecms-audit-head'] = page.head.hash
      set.headers['x-edgecms-audit-scope'] = access.scope
      set.headers['x-edgecms-audit-page-count'] = String(page.completeness.pageEventCount)
      set.headers['x-edgecms-audit-contiguous'] = page.completeness.contiguous ? '1' : '0'
      set.headers['x-edgecms-audit-reaches-head'] = page.completeness.reachesHead ? '1' : '0'
      return page.events.map((event) => JSON.stringify(event)).join('\n')
    }
    return { success: true as const, data: page }
  })
  .get('/completeness', { auth: true }, async ({ user, tenantCtx, workerEnv, db, set }) => {
    const auditDb = getAuditDb(workerEnv, db)
    const access = await resolveAuditScopeAccess({ user, tenantCtx, workerEnv, db: auditDb })
    if (!access.allowed) {
      set.status = access.status
      return createErrorEnvelope(access.code, access.message)
    }
    const report = await auditService.exportCompleteness(auditDb, access.scope)
    set.headers['cache-control'] = 'no-store'
    return { success: true as const, data: report }
  })
  .get('/verify', { auth: true }, async ({ user, tenantCtx, workerEnv, db, set }) => {
    const auditDb = getAuditDb(workerEnv, db)
    const access = await resolveAuditScopeAccess({ user, tenantCtx, workerEnv, db: auditDb })
    if (!access.allowed) {
      set.status = access.status
      return createErrorEnvelope(access.code, access.message)
    }
    const result = await auditService.verify(auditDb, access.scope)
    set.headers['cache-control'] = 'no-store'
    return { success: true as const, data: { scope: access.scope, ...result } }
  })
