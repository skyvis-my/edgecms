/**
 * Regression: the admin user listing reported no total and no hasMore, so a
 * client could not tell that members beyond the 100-row window existed.
 * Runs the REAL SQL engine (bun:sqlite/libsql via test-utils/real-d1 with the
 * actual migrations) so the count predicate is genuine SQL, not a mock chain.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { usersService } from './users.service'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function seedTenant(id: string, slug: string) {
  await harness.execute(
    'INSERT INTO tenants (id, slug, name, status, createdAt, updatedAt) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    [id, slug, `Tenant ${slug}`, 'active', '2024-01-01', '2024-01-01']
  )
}

async function seedUser(id: string, email: string, createdAt: number) {
  await harness.execute(
    'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?1, ?2, ?3, 0, ?4, ?4, ?5)',
    [id, `User ${id}`, email, createdAt, 'viewer']
  )
}

async function seedMembership(tenantId: string, userId: string, role = 'member') {
  await harness.execute(
    'INSERT INTO tenant_users (tenantId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4)',
    [tenantId, userId, role, '2024-01-01']
  )
}

describe('usersService.findAdminUsers pagination metadata', () => {
  it('reports a total and hasMore so rows beyond the window are reachable', async () => {
    await seedTenant('tenant-a', 'acme')
    for (let i = 0; i < 6; i++) {
      await seedUser(`u-${i}`, `u${i}@example.com`, 1000 + i)
      await seedMembership('tenant-a', `u-${i}`)
    }

    const first = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-a',
      superAdminEmails: [],
      page: 1,
      perPage: 2,
    })
    const last = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-a',
      superAdminEmails: [],
      page: 3,
      perPage: 2,
    })

    expect(first.total).toBe(6)
    expect(first.hasMore).toBe(true)
    expect(first.users.map((u) => u.id)).toEqual(['u-0', 'u-1'])

    expect(last.total).toBe(6)
    expect(last.hasMore).toBe(false)
    expect(last.users.map((u) => u.id)).toEqual(['u-4', 'u-5'])
  })

  it('counts the TENANT scope, never the global user table', async () => {
    await seedTenant('tenant-a', 'acme')
    await seedTenant('tenant-b', 'other')
    await seedUser('u-a', 'a@example.com', 1000)
    await seedUser('u-b1', 'b1@example.com', 2000)
    await seedUser('u-b2', 'b2@example.com', 3000)
    await seedUser('u-none', 'none@example.com', 4000)
    await seedMembership('tenant-a', 'u-a')
    await seedMembership('tenant-b', 'u-b1')
    await seedMembership('tenant-b', 'u-b2')

    const scoped = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-a',
      superAdminEmails: [],
    })
    expect(scoped.total).toBe(1)
    expect(scoped.hasMore).toBe(false)

    const global = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
    })
    expect(global.total).toBe(4)
  })

  it('is not inflated by memberships in OTHER tenants', async () => {
    // tenant_users is PRIMARY KEY(tenantId, userId), so the only way the same
    // user appears twice in one scope is a join that ignores the tenant
    // predicate (drizzle/migrations/0007_giant_loa.sql:16).
    await seedTenant('tenant-a', 'acme')
    await seedTenant('tenant-b', 'other')
    await seedUser('u-multi', 'multi@example.com', 1000)
    await seedMembership('tenant-a', 'u-multi', 'admin')
    await seedMembership('tenant-b', 'u-multi', 'owner')

    const result = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-a',
      superAdminEmails: [],
      page: 1,
      perPage: 1,
    })

    expect(result.total).toBe(1)
    expect(result.hasMore).toBe(false)
    expect(result.users.map((u) => u.id)).toEqual(['u-multi'])
  })

  it('defaults to a full window and still reports the total', async () => {
    for (let i = 0; i < 3; i++) {
      await seedUser(`g-${i}`, `g${i}@example.com`, 1000 + i)
    }

    const result = await usersService.findAdminUsers(db, { superAdminEmails: [] })

    expect(result.page).toBe(1)
    expect(result.perPage).toBe(100)
    expect(result.total).toBe(3)
    expect(result.hasMore).toBe(false)
  })
})
