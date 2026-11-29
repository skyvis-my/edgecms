import { expect } from 'bun:test'
import { Elysia } from 'elysia'

type AnyElysia = Elysia<any, any, any, any, any, any, any>

type TenantDerive = {
  tenant: { id: string; slug: string; name: string; status: string }
  resources: { mode: 'shared' }
}

type ErrorEnvelope = { success: boolean; error: { code: string } }

export function hasTenantContextStub(ctx: unknown): boolean {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    'tenant' in ctx &&
    typeof (ctx as { tenant: unknown }).tenant === 'object' &&
    (ctx as { tenant: unknown }).tenant !== null &&
    'tenant' in ((ctx as { tenant: unknown }).tenant as object) &&
    'resources' in ((ctx as { tenant: unknown }).tenant as object)
  )
}

export function getTenantContextStub(ctx: { tenant: unknown }): unknown {
  return ctx.tenant
}

function tenantDerive(tenantId: string): TenantDerive {
  return {
    tenant: { id: tenantId, slug: 'acme', name: 'Acme', status: 'active' },
    resources: { mode: 'shared' as const },
  }
}

export function createTenantApp(controller: AnyElysia, tenantId = 't1') {
  return new Elysia()
    .derive(() => ({ tenant: tenantDerive(tenantId) }))
    .use(controller)
}

export async function expectTenantRequired(response: Response): Promise<ErrorEnvelope> {
  expect(response.status).toBe(400)
  const body = (await response.json()) as ErrorEnvelope
  expect(body.success).toBe(false)
  expect(body.error.code).toBe('TENANT_REQUIRED')
  return body
}
