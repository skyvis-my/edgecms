import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { usersRepository } from '../../users/users.repository'
import { usersService } from '../../users/users.service'

describe('usersService', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('maps rows into admin users and de-duplicates by user id', async () => {
    vi.spyOn(usersRepository, 'findForAdminListing').mockResolvedValue([
      {
        id: 'u1',
        name: 'Jane Doe',
        email: 'jane@example.com',
        createdAt: 1736208000000,
        updatedAt: 1736208000000,
        globalRole: 'admin',
        tenantRole: 'member',
      },
      {
        id: 'u1',
        name: 'Jane Doe',
        email: 'jane@example.com',
        createdAt: 1736208000000,
        updatedAt: 1736208000000,
        globalRole: 'admin',
        tenantRole: 'member',
      },
    ])

    const result = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-1',
      superAdminEmails: [],
    })

    expect(usersRepository.findForAdminListing).toHaveBeenCalledWith(db, 'tenant-1')
    expect(result).toEqual([
      expect.objectContaining({
        id: 'u1',
        firstName: 'Jane',
        lastName: 'Doe',
        username: 'jane',
        role: 'admin',
      }),
    ])
  })

  it('marks configured super-admin emails as superadmin role', async () => {
    vi.spyOn(usersRepository, 'findForAdminListing').mockResolvedValue([
      {
        id: 'u2',
        name: 'Root User',
        email: 'root@example.com',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        globalRole: 'viewer',
        tenantRole: 'member',
      },
    ])

    const result = await usersService.findAdminUsers(db, {
      superAdminEmails: ['root@example.com'],
    })

    expect(result[0]?.role).toBe('superadmin')
  })
})
