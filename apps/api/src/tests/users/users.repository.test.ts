import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { usersRepository } from '../../users/users.repository'

describe('usersRepository', () => {
  it('uses leftJoin for global listing', async () => {
    const all = vi.fn(async () => [])
    const leftJoin = vi.fn(() => ({ all }))
    const innerJoin = vi.fn(() => ({ all }))
    const from = vi.fn(() => ({ leftJoin, innerJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db)

    expect(leftJoin).toHaveBeenCalledTimes(1)
    expect(innerJoin).not.toHaveBeenCalled()
  })

  it('uses innerJoin for tenant-scoped listing', async () => {
    const all = vi.fn(async () => [])
    const leftJoin = vi.fn(() => ({ all }))
    const innerJoin = vi.fn(() => ({ all }))
    const from = vi.fn(() => ({ leftJoin, innerJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, 'tenant-1')

    expect(innerJoin).toHaveBeenCalledTimes(1)
    expect(leftJoin).not.toHaveBeenCalled()
  })
})
