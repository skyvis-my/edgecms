import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

describe('usersRepository fail-closed tenant scoping', () => {
  it('treats an empty-string tenantId as scoped (innerJoin), never global', async () => {
    const { usersRepository } = await import(`./users.repository?bypass=${Date.now()}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const leftJoin = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ limit }))
    const from = vi.fn(() => ({ leftJoin, innerJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, '')

    expect(innerJoin).toHaveBeenCalledTimes(1)
    expect(leftJoin).not.toHaveBeenCalled()
  })

  it('uses leftJoin only for an explicit undefined tenantId (global scope)', async () => {
    const { usersRepository } = await import(`./users.repository?bypass=${Date.now() + 1}`)
    const all = vi.fn(async () => [])
    const offset = vi.fn(() => ({ all }))
    const limit = vi.fn(() => ({ offset }))
    const leftJoin = vi.fn(() => ({ limit }))
    const innerJoin = vi.fn(() => ({ limit }))
    const from = vi.fn(() => ({ leftJoin, innerJoin }))
    const select = vi.fn(() => ({ from }))
    const db = { select } as unknown as Database

    await usersRepository.findForAdminListing(db, undefined)

    expect(leftJoin).toHaveBeenCalledTimes(1)
    expect(innerJoin).not.toHaveBeenCalled()
  })
})