import { Elysia } from 'elysia'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { systemService } from './system.service'

export const systemController = new Elysia({ prefix: '/api/admin/system' })
  .use(withTenantBindings)
  .get('/stats', ({ db }) => systemService.getStats(db))
