/**
 * Behavioral tenant-isolation tests for the admin user listing, running the
 * REAL SQL engine (bun:sqlite via test-utils/real-d1 with the actual
 * migrations), not mocked query chains.
 *
 * Proves (each would fail if the tenant predicate / unscoped-join removal
 * were reverted):
 *  1. A tenant-scoped listing NEVER shows a user who is not a member of that
 *     tenant, and reports the MEMBER OF THAT TENANT's role in tenantRole
 *     (a user is admin in tenant A, owner in tenant B: scoped listings must
 *     not cross the roles over).
 *  2. The global listing returns exactly one row per user with a NULL
 *     tenantRole (no membership join), so multi-tenant members cannot crowd
 *     other users out of the LIMIT window (row inflation → silent truncation).
 *  3. Pagination (page/perPage + offset) reaches users beyond the first
 *     window; page*perPage is clamped to the repo-wide 10000 window.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { usersRepository } from './users.repository'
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

async function seedUser(id: string, email: string, createdAt: number, role = 'viewer') {
  await harness.execute(
    'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?1, ?2, ?3, 0, ?4, ?4, ?5)',
    [id, `User ${id}`, email, createdAt, role]
  )
}

async function seedMembership(tenantId: string, userId: string, role: string) {
  await harness.execute(
    'INSERT INTO tenant_users (tenantId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4)',
    [tenantId, userId, role, '2024-01-01']
  )
}

/**
 * Scenario:
 *  - u-multi: member of tenant A as 'admin' AND tenant B as 'owner'
 *  - u-b:     member of tenant B only
 *  - u-none:  no memberships (global user)
 * created in that order so a deterministic createdAt page window exists.
 */
async function seedCrossTenantUsers() {
  await seedTenant('tenant-a', 'acme')
  await seedTenant('tenant-b', 'other')
  await seedUser('u-multi', 'multi@example.com', 1000)
  await seedUser('u-b', 'b@example.com', 2000)
  await seedUser('u-none', 'none@example.com', 3000)
  await seedMembership('tenant-a', 'u-multi', 'admin')
  await seedMembership('tenant-b', 'u-multi', 'owner')
  await seedMembership('tenant-b', 'u-b', 'member')
}

describe('usersRepository.findForAdminListing (real D1)', () => {
  it('tenant-scoped listing excludes users outside that tenant and carries THAT tenant role', async () => {
    await seedCrossTenantUsers()

    const rows = await usersRepository.findForAdminListing(db, 'tenant-a')

    // u-b is a tenant-B member only: it must not appear in tenant A's list.
    expect(rows.map((r) => r.id)).toEqual(['u-multi'])
    // The role shown is tenant A's ('admin'), never tenant B's ('owner').
    expect(rows[0]?.tenantRole).toBe('admin')
  })

  it('tenant-scoped listing reports the tenant-B roles for tenant B', async () => {
    await seedCrossTenantUsers()

    const rows = await usersRepository.findForAdminListing(db, 'tenant-b')

    expect(rows.map((r) => r.id).sort()).toEqual(['u-b', 'u-multi'])
    const multi = rows.find((r) => r.id === 'u-multi')
    expect(multi?.tenantRole).toBe('owner')
    const b = rows.find((r) => r.id === 'u-b')
    expect(b?.tenantRole).toBe('member')
  })

  it('global listing returns one row per user with NULL tenantRole (no membership join)', async () => {
    await seedCrossTenantUsers()

    const rows = await usersRepository.findForAdminListing(db, undefined)

    // u-multi has TWO memberships; an unscoped join would duplicate the row
    // (and attribute an arbitrary tenant role). Fixed contract: 1 row, NULL.
    expect(rows.map((r) => r.id)).toEqual(['u-multi', 'u-b', 'u-none'])
    expect(rows.every((r) => r.tenantRole === null)).toBe(true)
  })

  it('global listing LIMIT window covers distinct USERS, not membership rows', async () => {
    await seedCrossTenantUsers()
    // Extra memberships inflate the legacy unscoped join: 2 more rows for
    // u-multi in yet more tenants.
    await seedTenant('tenant-c', 'third')
    await seedTenant('tenant-d', 'fourth')
    await seedMembership('tenant-c', 'u-multi', 'admin')
    await seedMembership('tenant-d', 'u-multi', 'admin')

    const page1 = await usersRepository.findForAdminListing(db, undefined, { limit: 2, offset: 0 })
    const page2 = await usersRepository.findForAdminListing(db, undefined, { limit: 2, offset: 2 })

    // With the unscoped join, page 1 would be [u-multi x2] and u-none would
    // be pushed past the window. Fixed: distinct users, full coverage.
    expect(page1.map((r) => r.id)).toEqual(['u-multi', 'u-b'])
    expect(page2.map((r) => r.id)).toEqual(['u-none'])
  })
})

describe('usersService.findAdminUsers pagination + role attribution (real D1)', () => {
  it('pages through the whole listing instead of silently truncating at 100 join rows', async () => {
    // 6 users, the first one a member of 3 tenants (6 legacy join rows).
    await seedTenant('tenant-a', 'acme')
    for (let i = 0; i < 6; i++) {
      await seedUser(`u-${i}`, `u${i}@example.com`, 1000 + i)
    }
    for (let i = 0; i < 3; i++) {
      await seedTenant(`tenant-x${i}`, `x${i}`)
      await seedMembership(`tenant-x${i}`, 'u-0', 'admin')
    }

    const first = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 1,
      perPage: 2,
    })
    const second = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 2,
      perPage: 2,
    })
    const third = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 3,
      perPage: 2,
    })

    const ids = [...first.users, ...second.users, ...third.users].map((u) => u.id)
    expect(ids).toEqual(['u-0', 'u-1', 'u-2', 'u-3', 'u-4', 'u-5'])
    expect(first.page).toBe(1)
    expect(first.perPage).toBe(2)
  })

  it('clamps page*perPage to the 10000 window and perPage to 100', async () => {
    await seedUser('u-1', 'only@example.com', 1000)

    const deep = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 1_000_000,
      perPage: 50,
    })
    // maxPage = floor(10000 / 50) = 200 → offset 9950 → empty page, no scan.
    expect(deep.page).toBe(200)
    expect(deep.users).toEqual([])

    const huge = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 0,
      perPage: 99999,
    })
    expect(huge.perPage).toBe(100)
    expect(huge.page).toBe(1)
  })

  it('tenant-scoped service listing never leaks other tenants members', async () => {
    await seedCrossTenantUsers()

    const result = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-a',
      superAdminEmails: [],
    })

    expect(result.users.map((u) => u.id)).toEqual(['u-multi'])
  })
})
