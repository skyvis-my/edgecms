import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

describe('usersRepository', () => {
  it('global listing selects no tenant join (NULL-scoped tenantRole)', async () => {
    const { usersRepository } = (await import(`../../users/users.repository`)) as any
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const orderBy = vi.fn(() => ({ limit }))
    const leftJoin = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ limit }))
    const from = vi.fn(() => ({ leftJoin, innerJoin, orderBy }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db)

    // Global scope must NOT join tenant_users: an unscoped join multiplies
    // rows per membership and attributes an arbitrary tenant's role.
    expect(leftJoin).not.toHaveBeenCalled()
    expect(innerJoin).not.toHaveBeenCalled()
    expect(orderBy).toHaveBeenCalledTimes(1)
    expect(limit).toHaveBeenCalledTimes(1)
  })

  it('uses innerJoin for tenant-scoped listing', async () => {
    const { usersRepository } = (await import(`../../users/users.repository`)) as any
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const leftJoin = vi.fn(() => ({ limit }))
    const orderBy = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ leftJoin, innerJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, 'tenant-1')

    expect(innerJoin).toHaveBeenCalledTimes(1)
    expect(leftJoin).not.toHaveBeenCalled()
    expect(orderBy).toHaveBeenCalledTimes(1)
    expect(limit).toHaveBeenCalledTimes(1)
  })
})
