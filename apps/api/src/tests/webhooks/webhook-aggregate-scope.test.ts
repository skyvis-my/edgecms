/**
 * Round-8 regression: the cross-tenant webhook aggregate must be STATED, never defaulted.
 *
 * `webhooksRepository.countByTenant` / `summarizeByTenant` gate their tenant
 * predicate on `if (tenantId && ...)`, so a caller that passes nothing silently
 * gets an aggregate summed across EVERY tenant. This controller class of bug is
 * the one round 7 already closed in `system.controller.ts`
 * (`resolveAdminTenantScope`), and it survives here because the dual-mount model
 * (`src/routes/core-routes.ts` mounts controllers globally AND under
 * `/api/tenants/:tenantSlug`) means `tenantCtx` — and therefore the resolved
 * scope — is `undefined` on the un-prefixed mount.
 *
 * The instance-wide sweep itself is legitimate (a proven super admin asks for it
 * on purpose), so the fix is not to make `undefined` mean `'global'` at the
 * service boundary: it is to remove the AMBIGUITY in the repository signature.
 * Callers must pick one of exactly three answers:
 *   1. a tenant id            -> that tenant's rows only
 *   2. 'all-tenants'          -> the deliberate instance-wide sum
 *   3. 'global' / nothing     -> the 'global' partition (FAIL CLOSED)
 *
 * Case 3 is the regression this file exists to prevent: "forgot the argument"
 * must never be able to read like "aggregated on purpose".
 *
 * Uses the real SQLite D1 harness (`test-utils/real-d1.ts`) rather than the
 * chain mock: a mock without a `where` step cannot distinguish "scoped" from
 * "no WHERE emitted", which is exactly the distinction under test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '../../database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import {
  webhooksRepository,
  WEBHOOK_SCOPE_ALL_TENANTS,
  type WebhookTenantScope,
} from '../../webhooks/webhooks.repository'

let harness: RealD1Harness
let db: Database

const OLD = '2025-01-01T00:00:00.000Z'

async function seedWebhook(id: string, tenantId: string, enabled = true) {
  await harness.execute(
    'INSERT INTO webhooks (id, tenant_id, url, events, secret, enabled, retry_max_retries, retry_backoff, retry_timeout, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 5, ?7, 30, ?8, ?8)',
    [
      id,
      tenantId,
      `https://example.com/${id}`,
      '["entry.created"]',
      'secret-value',
      enabled ? 1 : 0,
      'exponential',
      OLD,
    ]
  )
}

async function seedDelivery(id: string, webhookId: string, status: string) {
  await harness.execute(
    'INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_retry_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, NULL, ?7)',
    [
      id,
      webhookId,
      `${id}-event`,
      'entry.created',
      JSON.stringify({ id, event: 'entry.created' }),
      status,
      OLD,
    ]
  )
}

/** 'global' 1 + tenant-a 2 + tenant-b 1 = 4 rows across 3 scopes. */
beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seedWebhook('wh-global', 'global')
  await seedWebhook('wh-a1', 'tenant-a')
  await seedWebhook('wh-a2', 'tenant-a', false)
  await seedWebhook('wh-b1', 'tenant-b')
  await seedDelivery('dl-a1', 'wh-a1', 'failed')
  await seedDelivery('dl-b1', 'wh-b1', 'delivered')
})

afterEach(() => harness.close())

describe('webhooksRepository aggregate scope selector', () => {
  it('counts only the caller tenant when handed a tenant id', async () => {
    expect(await webhooksRepository.countByTenant(db, 'tenant-a')).toBe(2)
    expect(await webhooksRepository.countByTenant(db, 'tenant-b')).toBe(1)
  })

  it('sums every tenant ONLY for the explicit all-tenants selector', async () => {
    expect(await webhooksRepository.countByTenant(db, WEBHOOK_SCOPE_ALL_TENANTS)).toBe(4)
  })

  it("fails closed to the 'global' partition when a caller states no scope", async () => {
    // The whole point of the item: an omitted argument must NOT be a sum.
    const forgotten = undefined as unknown as WebhookTenantScope
    expect(await webhooksRepository.countByTenant(db, forgotten)).toBe(1)
    expect(await webhooksRepository.countByTenant(db, '')).toBe(1)
    expect(await webhooksRepository.countByTenant(db, 'global')).toBe(1)
  })

  it('summarizes one tenant, the instance, or the global partition — never by accident', async () => {
    const scoped = await webhooksRepository.summarizeByTenant(db, 'tenant-a')
    expect(scoped).toMatchObject({ total: 2, enabled: 1, failed: 1 })

    const aggregate = await webhooksRepository.summarizeByTenant(db, WEBHOOK_SCOPE_ALL_TENANTS)
    expect(aggregate.total).toBe(4)
    expect(aggregate.failed).toBe(1)
    expect(aggregate.delivered).toBe(1)
    expect(aggregate.total).toBeGreaterThan(scoped.total)

    const forgotten = undefined as unknown as WebhookTenantScope
    const closed = await webhooksRepository.summarizeByTenant(db, forgotten)
    expect(closed.total).toBe(1)
    expect(closed.failed).toBe(0)
    expect(closed.total).not.toBe(aggregate.total)
  })

  it("treats a literal 'global' tenant scope and an unknown tenant id as scoped reads", async () => {
    expect(await webhooksRepository.countByTenant(db, 'tenant-does-not-exist')).toBe(0)
    const closed = await webhooksRepository.summarizeByTenant(db, 'tenant-does-not-exist')
    expect(closed.total).toBe(0)
  })
})

/**
 * Compile-time half of the contract. `@ts-expect-error` is only satisfied while
 * the argument really is required: if a future edit re-widens the parameter to
 * `tenantId?: string`, tsc reports an UNUSED directive and the gate fails.
 */
describe('webhooksRepository aggregate scope is not optional', () => {
  it('rejects a call that omits the scope selector', () => {
    // @ts-expect-error countByTenant requires an explicit WebhookTenantScope
    void webhooksRepository.countByTenant(db)
    // @ts-expect-error summarizeByTenant requires an explicit WebhookTenantScope
    void webhooksRepository.summarizeByTenant(db)
    expect(true).toBe(true)
  })
})
