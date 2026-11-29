import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

describe('usersRepository fail-closed tenant scoping', () => {
  it('treats an empty-string tenantId as scoped (innerJoin), never global', async () => {
    const { usersRepository } = await import(`./users.repository?bypass=${Date.now()}`)
    const all = vi.fn(async () => [])
    const limit = vi.fn(() => ({ offset: vi.fn(() => ({ all })) }))
    const orderBy = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ orderBy }))
    const leftJoin = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ innerJoin, leftJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, '')

    expect(innerJoin).toHaveBeenCalledTimes(1)
    expect(leftJoin).not.toHaveBeenCalled()
  })

  it('uses NO membership join at all for an explicit undefined tenantId (global scope)', async () => {
    const { usersRepository } = await import(`./users.repository?bypass=${Date.now() + 1}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const orderBy = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ orderBy }))
    const leftJoin = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ innerJoin, leftJoin, orderBy }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, undefined)

    // Restated contract: the global listing dropped the unscoped
    // leftJoin(tenant_users) entirely (row inflation + cross-tenant role
    // attribution). Any join here is the regression this guards.
    expect(leftJoin).not.toHaveBeenCalled()
    expect(innerJoin).not.toHaveBeenCalled()
    expect(limit).toHaveBeenCalledTimes(1)
    expect(orderBy).toHaveBeenCalledTimes(1)
  })
})
