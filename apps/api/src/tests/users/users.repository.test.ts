import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

describe('usersRepository', () => {
  // Restated for the corrected global-listing contract: the global branch no
  // longer leftJoins tenant_users at all (the unscoped join inflated rows and
  // attributed an arbitrary tenant's role). See
  // src/users/users.repository.tenant-real.test.ts for behavioral coverage.
  it('global listing queries the user table alone with limit/offset (no join)', async () => {
    const { usersRepository } = await import(`../../users/users.repository?bypass=${Date.now()}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const orderBy = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ orderBy }))
    const leftJoin = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ innerJoin, leftJoin, orderBy }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db)

    expect(leftJoin).not.toHaveBeenCalled()
    expect(innerJoin).not.toHaveBeenCalled()
    expect(limit).toHaveBeenCalledTimes(1)
    expect(offset).toHaveBeenCalledTimes(1)
  })

  it('uses innerJoin for tenant-scoped listing', async () => {
    const { usersRepository } = await import(`../../users/users.repository?bypass=${Date.now()}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const orderBy = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ orderBy }))
    const leftJoin = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ innerJoin, leftJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, 'tenant-1')

    expect(innerJoin).toHaveBeenCalledTimes(1)
    expect(leftJoin).not.toHaveBeenCalled()
    expect(limit).toHaveBeenCalledTimes(1)
  })

  it('passes pagination limit/offset through to the query', async () => {
    const { usersRepository } = await import(`../../users/users.repository?bypass=${Date.now() + 1}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const orderBy = vi.fn(() => ({ limit }))
    const from = vi.fn(() => ({ orderBy }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, undefined, { limit: 10, offset: 500 })

    expect(limit).toHaveBeenCalledTimes(1)
    expect(offset).toHaveBeenCalledTimes(1)
  })
})
