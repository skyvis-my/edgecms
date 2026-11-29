import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING } from '@/assets/file-policy'

vi.mock('@/observability/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('@/auth/rbac.service', () => ({
  rbacService: { seedBuiltInRoles: vi.fn(async () => undefined) },
}))
// builtin-roles is dependency-free (type-only imports): use the real module.
// Prefer the REAL schema barrel when deps are installed so this file's mock
// never leaks empty table objects into sibling suites (bun shares one mock
// registry per process). Falls back to stubs only when deps are absent.
vi.mock('@/database/schema', async () => {
  try {
    // Non-literal specifier: tsc cannot resolve query-suffixed modules.
    const realModule = '../database/schema/index.ts?real'
    return await import(realModule)
  } catch {
    return { permissions: {}, roles: {}, tenants: {} }
  }
})
// provisioning.service + cors-cache are dependency-free; use the real modules
// so sibling suites testing them are not affected by mock-registry leakage.
vi.mock('./tenants.repository', () => ({
  tenantsRepository: {
    findAll: vi.fn(),
    findAllWithUserCount: vi.fn(),
    findBySlug: vi.fn(async () => undefined),
    findById: vi.fn(async () => ({ id: 't1', slug: 'acme', name: 'Acme', status: 'active' })),
    create: vi.fn(async (_db: unknown, values: Record<string, unknown>) => ({
      id: 't-new',
      ...values,
    })),
    update: vi.fn(async (_db: unknown, id: string, patch: Record<string, unknown>) => ({
      id,
      slug: 'acme',
      ...patch,
    })),
    deleteById: vi.fn(async () => true),
    findUserTenants: vi.fn(),
    findTenantUsers: vi.fn(),
    findTenantUsersWithDetails: vi.fn(),
    findTenantUser: vi.fn(),
    addUserToTenant: vi.fn(),
    removeUserFromTenant: vi.fn(),
    updateUserRole: vi.fn(),
    getResources: vi.fn(),
    setResources: vi.fn(),
    deleteResources: vi.fn(),
  },
}))

import { tenantsRepository } from './tenants.repository'
import { rbacService } from '@/auth/rbac.service'
import { tenantsService } from './tenants.service'

const mockRepo = tenantsRepository as unknown as {
  findBySlug: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
}
const mockRbac = rbacService as unknown as { seedBuiltInRoles: ReturnType<typeof vi.fn> }

describe('tenantsService media upload hard ceiling', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    // Re-arm implementations: sibling suites call vi.clearAllMocks/restoreAllMocks
    // globally, which can wipe factory-time mock implementations.
    mockRepo.findBySlug.mockResolvedValue(undefined)
    mockRepo.findById.mockResolvedValue({ id: 't1', slug: 'acme', name: 'Acme', status: 'active' })
    mockRepo.create.mockImplementation(async (_db: unknown, values: Record<string, unknown>) => ({
      id: 't-new',
      ...values,
    }))
    mockRepo.update.mockImplementation(async (_db: unknown, id: string, patch: Record<string, unknown>) => ({
      id,
      slug: 'acme',
      ...patch,
    }))
    mockRbac.seedBuiltInRoles.mockResolvedValue(undefined)
  })

  it('rejects create with mediaUploadMaxBytes above the server ceiling', async () => {
    const result = await tenantsService.create(db, {
      name: 'Acme',
      slug: 'acme',
      mediaUploadMaxBytes: MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING + 1,
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('server hard ceiling')
    }
    expect(mockRepo.create).not.toHaveBeenCalled()
  })

  it('accepts create at exactly the ceiling and keeps lower tenant caps', async () => {
    const atCeiling = await tenantsService.create(db, {
      name: 'Acme',
      slug: 'acme',
      mediaUploadMaxBytes: MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING,
    })
    expect(atCeiling.success).toBe(true)

    const lower = await tenantsService.create(db, {
      name: 'Acme',
      slug: 'acme',
      mediaUploadMaxBytes: 1024,
    })
    expect(lower.success).toBe(true)
    if (lower.success) expect(lower.data.mediaUploadMaxBytes).toBe(1024)
  })

  it('rejects update raising mediaUploadMaxBytes above the ceiling', async () => {
    const result = await tenantsService.update(db, 't1', {
      mediaUploadMaxBytes: 100 * 1024 * 1024,
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('server hard ceiling')
    }
    expect(mockRepo.update).not.toHaveBeenCalled()
  })

  it('allows update lowering mediaUploadMaxBytes', async () => {
    const result = await tenantsService.update(db, 't1', { mediaUploadMaxBytes: 2 * 1024 * 1024 })
    expect(result.success).toBe(true)
    expect(mockRepo.update).toHaveBeenCalled()
  })

  it('still rejects non-positive-integer caps', async () => {
    for (const value of [0, -5, 1.5]) {
      const result = await tenantsService.create(db, {
        name: 'Acme',
        slug: 'acme',
        mediaUploadMaxBytes: value,
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.message).toContain('positive integer')
      }
    }
  })
})