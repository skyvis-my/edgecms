import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'

const mockFindForAdminListing = vi.fn()
const mockCountForAdminListing = vi.fn()

mock.module('../../users/users.repository', () => ({
  usersRepository: {
    findForAdminListing: mockFindForAdminListing,
    countForAdminListing: mockCountForAdminListing,
  },
}))

async function loadUsersService() {
  const module = await import(`../../users/users.service?bypass=${Date.now()}`)
  return module.usersService
}

describe('usersService', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    mockFindForAdminListing.mockResolvedValue([])
    mockCountForAdminListing.mockResolvedValue(0)
  })

  // The listing is server-driven pagination, so `total` must come from the count
  // over the same tenant scope as the rows, and `hasMore` from the window — not
  // from the page length, which is capped at perPage.
  it('reports the tenant-scoped total and derives hasMore from it', async () => {
    const usersService = await loadUsersService()
    mockFindForAdminListing.mockResolvedValue([
      {
        id: 'u1',
        name: 'One Two',
        email: 'u1@example.test',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        globalRole: 'admin',
        tenantRole: 'admin',
      },
    ])
    mockCountForAdminListing.mockResolvedValue(137)

    const result = await usersService.findAdminUsers(db, {
      tenantId: 't1',
      superAdminEmails: [],
      page: 1,
      perPage: 1,
    })

    expect(mockCountForAdminListing).toHaveBeenCalledWith(db, 't1')
    expect(result.total).toBe(137)
    expect(result.page).toBe(1)
    expect(result.perPage).toBe(1)
    expect(result.hasMore).toBe(true)
  })

  it('reports hasMore false on the final page', async () => {
    const usersService = await loadUsersService()
    mockFindForAdminListing.mockResolvedValue([
      {
        id: 'u1',
        name: 'One Two',
        email: 'u1@example.test',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        globalRole: 'admin',
        tenantRole: 'admin',
      },
    ])
    mockCountForAdminListing.mockResolvedValue(3)

    const result = await usersService.findAdminUsers(db, {
      tenantId: 't1',
      superAdminEmails: [],
      page: 3,
      perPage: 1,
    })

    expect(result.total).toBe(3)
    expect(result.hasMore).toBe(false)
  })

  // Restated for the corrected listing contract: findAdminUsers now returns
  // { users, page, perPage } and forwards a clamped limit/offset window to the
  // repository instead of relying on the repo's implicit 100-row join dump.
  it('maps rows into admin users and de-duplicates by user id', async () => {
    mockFindForAdminListing.mockResolvedValue([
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

    const usersService = await loadUsersService()
    const result = await usersService.findAdminUsers(db, {
      tenantId: 'tenant-1',
      superAdminEmails: [],
    })

    expect(mockFindForAdminListing).toHaveBeenCalledWith(db, 'tenant-1', { limit: 100, offset: 0 })
    expect(result.users).toEqual([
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
    mockFindForAdminListing.mockResolvedValue([
      {
        id: 'u2',
        name: 'Root User',
        email: 'root@example.com',
        emailVerified: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        globalRole: 'viewer',
        tenantRole: 'member',
      },
    ])

    const usersService = await loadUsersService()
    const result = await usersService.findAdminUsers(db, {
      superAdminEmails: ['root@example.com'],
    })

    expect(result.users[0]?.role).toBe('superadmin')
  })

  // r6-e-f-superadmin-email: this path used to be a raw
  // `superAdminEmails.includes(row.email.toLowerCase())`, i.e. a second copy of
  // the grant rule that had no verification concept at all. It now shares the
  // single predicate, so an unverified row is listed as what it is.
  it('does not mark an allowlisted-but-unverified email as superadmin', async () => {
    mockFindForAdminListing.mockResolvedValue([
      {
        id: 'u3',
        name: 'Squatter',
        email: 'Root@Example.com',
        emailVerified: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        globalRole: 'viewer',
        tenantRole: 'member',
      },
    ])

    const usersService = await loadUsersService()
    const result = await usersService.findAdminUsers(db, {
      superAdminEmails: ['root@example.com'],
    })

    expect(result.users[0]?.role).not.toBe('superadmin')
  })

  it('translates page/perPage into the repository offset window', async () => {
    const usersService = await loadUsersService()
    const result = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 3,
      perPage: 25,
    })

    expect(mockFindForAdminListing).toHaveBeenCalledWith(db, undefined, { limit: 25, offset: 50 })
    expect(result.page).toBe(3)
    expect(result.perPage).toBe(25)
  })

  it('clamps perPage to 100 and page*perPage to the 10000 window', async () => {
    const usersService = await loadUsersService()
    const result = await usersService.findAdminUsers(db, {
      superAdminEmails: [],
      page: 1_000_000,
      perPage: 500,
    })

    // perPage → 100, maxPage → 100 → offset 9900
    expect(result.perPage).toBe(100)
    expect(result.page).toBe(100)
    expect(mockFindForAdminListing).toHaveBeenCalledWith(db, undefined, { limit: 100, offset: 9900 })
  })
})
