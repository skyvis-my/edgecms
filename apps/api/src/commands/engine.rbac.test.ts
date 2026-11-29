import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { CommandContext } from '@/commands/engine'

// Mock handler modules so the engine runs without a real database.
mock.module('@/commands/handlers/entry-handlers', () => ({
  handleCreateEntry: vi.fn(),
  handleUpdateEntry: vi.fn(),
  handleDeleteEntry: vi.fn(),
  handleBulkUpdate: vi.fn(),
  handleUpdateSingleton: vi.fn(),
}))

mock.module('@/commands/handlers/publishing-handlers', () => ({
  handlePublishNow: vi.fn(),
  handleUnpublishNow: vi.fn(),
}))

mock.module('@/commands/handlers/relation-handlers', () => ({
  handleLinkRelation: vi.fn(),
  handleUnlinkRelation: vi.fn(),
}))

mock.module('@/commands/handlers/scheduling-handlers', () => ({
  handleSchedulePublish: vi.fn(),
  handleScheduleUnpublish: vi.fn(),
  handleCancelSchedule: vi.fn(),
}))

mock.module('@/commands/diff.service', () => ({
  computeDiff: vi.fn().mockResolvedValue([]),
}))

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockResolvedValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))

mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))

mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: { execute: vi.fn() },
}))

import {
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
} from '@/commands/handlers/entry-handlers'
import { handlePublishNow } from '@/commands/handlers/publishing-handlers'
import { eventBus } from '@/webhooks/event-bus'
import { __resetPreviewReceiptStoreForTests } from '@/ai/preview-receipt.service'

const { executeCommand } = await import(`@/commands/engine?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>
const mockUpdateEntry = handleUpdateEntry as unknown as ReturnType<typeof vi.fn>
const mockDeleteEntry = handleDeleteEntry as unknown as ReturnType<typeof vi.fn>
const mockPublishNow = handlePublishNow as unknown as ReturnType<typeof vi.fn>

/**
 * Mock Drizzle-style db answering the executor role lookups:
 * - select({ role }) -> usersRepository.findRoleById
 * - select({ id })   -> usersRepository.findFirstUserId
 */
function makeRoleDb(opts: {
  rolesByUser?: Record<string, string>
  firstUserId?: string
  selectThrows?: boolean
}): Database {
  const insertValues = vi.fn().mockReturnThis()
  return {
    insert: vi.fn().mockReturnValue({ values: insertValues }),
    select: vi.fn((fields: Record<string, unknown>) => {
      if (opts.selectThrows) throw new Error('db unavailable')
      const isRoleQuery = 'role' in fields
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: async () => {
          if (isRoleQuery) {
            // findRoleById filters by userId; the mock resolves per-user
            // roles via the where() call argument captured below.
            return chain.__roleRows ?? []
          }
          return opts.firstUserId ? [{ id: opts.firstUserId }] : []
        },
      }
      // Capture the userId from the where() predicate is not feasible with
      // opaque drizzle SQL; instead expose a setter used by tests that need
      // per-user roles. Default: single-role lookup table.
      const roles = opts.rolesByUser ?? {}
      const userIds = Object.keys(roles)
      chain.__roleRows = userIds.length === 1 && roles[userIds[0]!] ? [{ role: roles[userIds[0]!] }] : []
      chain.where = (predicate: unknown) => {
        // Drizzle eq() SQL objects carry the bound value; extract any string
        // that matches a known userId to resolve per-user roles.
        const bound = (predicate as { queryChunks?: unknown[] })?.queryChunks
        if (Array.isArray(bound)) {
          for (const chunk of bound) {
            const value = (chunk as { value?: unknown })?.value
            if (typeof value === 'string' && value in roles) {
              chain.__roleRows = [{ role: roles[value] }]
            }
          }
        }
        return chain
      }
      return chain
    }),
  } as unknown as Database
}

function envelope(overrides: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'RBAC probe' } },
    actor: { userId: 'user1', source: 'admin' },
    timestamp: new Date().toISOString(),
    ...overrides,
  }
}

describe('executor-side RBAC in executeCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    mockCreateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockUpdateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockDeleteEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockPublishNow.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
  })

  describe('boundary-resolved role (ctx.actorRole)', () => {
    const viewerCtx = (): CommandContext => ({
      db: makeRoleDb({}),
      actor: { userId: 'user1', source: 'admin' },
      actorRole: 'viewer',
    })

    it('denies viewer createEntry/updateEntry/deleteEntry/publishNow with FORBIDDEN', async () => {
      const types = ['createEntry', 'updateEntry', 'deleteEntry', 'publishNow'] as const
      for (const type of types) {
        const result = await executeCommand(viewerCtx(), envelope({ type }))
        expect(result.status).toBe('failed')
        expect(result.error?.code).toBe('FORBIDDEN')
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
      expect(mockUpdateEntry).not.toHaveBeenCalled()
      expect(mockDeleteEntry).not.toHaveBeenCalled()
      expect(mockPublishNow).not.toHaveBeenCalled()
    })

    it('denies viewer dry-run previews (receipt minting is a mutation capability)', async () => {
      const result = await executeCommand(viewerCtx(), envelope({ dryRun: true }))
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
    })

    it('allows editors to mutate', async () => {
      const ctx: CommandContext = { ...viewerCtx(), actorRole: 'editor' }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })

    it('allows admins to mutate', async () => {
      const ctx: CommandContext = { ...viewerCtx(), actorRole: 'admin' }
      const result = await executeCommand(ctx, envelope({ type: 'deleteEntry' }))
      expect(result.status).toBe('success')
      expect(mockDeleteEntry).toHaveBeenCalledTimes(1)
    })

    it('allows tenant owner and super_admin MCP roles', async () => {
      for (const actorRole of ['owner', 'super_admin']) {
        const ctx: CommandContext = { ...viewerCtx(), actorRole }
        const result = await executeCommand(ctx, envelope())
        expect(result.status).toBe('success')
      }
    })

    it('keeps static-key MCP admin (source ai + actorRole admin) working', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({}),
        actor: { userId: 'mcp-key-1', source: 'ai' },
        actorRole: 'admin',
      }
      const result = await executeCommand(
        ctx,
        envelope({ actor: { userId: 'mcp-key-1', source: 'ai' }, transactionId: 'tx-1' })
      )
      expect(result.status).toBe('success')
    })
  })

  describe('internal / system flows stay exempt', () => {
    it('allows sync and scheduler sources even with a viewer role present', async () => {
      for (const source of ['sync', 'scheduler'] as const) {
        const ctx: CommandContext = {
          db: makeRoleDb({}),
          actor: { userId: 'user1', source },
          actorRole: 'viewer',
        }
        const result = await executeCommand(ctx, envelope({ actor: { userId: 'user1', source } }))
        expect(result.status).toBe('success')
      }
    })

    it('allows envelopes without a userId', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({}),
        actor: { userId: '', source: 'ai' },
        actorRole: 'viewer',
      }
      const result = await executeCommand(
        ctx,
        envelope({ actor: { userId: '', source: 'ai' }, transactionId: 'tx-1' })
      )
      expect(result.status).toBe('success')
    })

    it('treats non-queryable database harnesses as trusted internal flows', async () => {
      const insertValues = vi.fn().mockReturnThis()
      const ctx: CommandContext = {
        db: { insert: vi.fn().mockReturnValue({ values: insertValues }) } as unknown as Database,
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('success')
    })
  })

  describe('persisted-role resolution when no boundary role is set', () => {
    it('denies a persisted viewer', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { user1: 'viewer' } }),
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('allows a persisted editor', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { user1: 'editor' } }),
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('success')
    })

    it('bootstraps the first user as admin when no role is persisted', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ firstUserId: 'user1' }),
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('success')
    })

    it('denies an unknown user with no persisted role (fail closed)', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ firstUserId: 'someone-else' }),
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
    })

    it('fails closed when the role lookup errors', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ selectThrows: true }),
        actor: { userId: 'user1', source: 'admin' },
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
    })
  })

  describe('transaction envelopes', () => {
    it('denies a viewer parent transaction before any sub-command runs', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({}),
        actor: { userId: 'user1', source: 'admin' },
        actorRole: 'viewer',
      }
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          payload: { commands: [envelope()] },
        })
      )
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('denies a viewer sub-envelope inside an admin transaction', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { 'admin-user': 'admin', 'viewer-user': 'viewer' } }),
        actor: { userId: 'admin-user', source: 'admin' },
      }
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          actor: { userId: 'admin-user', source: 'admin' },
          payload: {
            commands: [
              envelope({ actor: { userId: 'viewer-user', source: 'admin' } }),
            ],
          },
        })
      )
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('allows an admin transaction with admin sub-envelopes', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { 'admin-user': 'admin' } }),
        actor: { userId: 'admin-user', source: 'admin' },
      }
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          actor: { userId: 'admin-user', source: 'admin' },
          payload: {
            commands: [envelope({ actor: { userId: 'admin-user', source: 'admin' } })],
          },
        })
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })
  })
})