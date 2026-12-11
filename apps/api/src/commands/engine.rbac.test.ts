import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { CommandContext } from '@/commands/engine'
import { processedCommands } from '@/database/schema'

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

// Custom-role grant lookup: 'support-lead' holds a legacy TenantAdminApi
// mutate row (read-honoured gate subject); every other role gets none.
const mockGetEffectivePermissions = vi.fn(async (_db: unknown, _scope: unknown, role: string) =>
  role === 'support-lead'
    ? { success: true as const, data: [{ subject: 'TenantAdminApi', action: 'mutate' }] }
    : { success: true as const, data: [] }
)
mock.module('@/auth/rbac.service', () => ({
  rbacService: { getEffectivePermissions: mockGetEffectivePermissions },
}))

import {
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
} from '@/commands/handlers/entry-handlers'
import { handlePublishNow } from '@/commands/handlers/publishing-handlers'
import { eventBus } from '@/webhooks/event-bus'
import { rbacService } from '@/auth/rbac.service'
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

/**
 * Mock db double backed by an in-memory processed_commands store so the
 * engine idempotency reserve -> terminalize -> cached-replay flow actually
 * observes persisted rows across executeCommand calls. makeRoleDb's select
 * mock throws for fieldless queries (commandsRepository.findById), which
 * makes checkIdempotency treat every slot as absent — unusable for
 * terminalization assertions.
 */
function makeProcessedStoreDb(opts: { rolesByUser?: Record<string, string> } = {}) {
  const rows = new Map<string, Record<string, unknown>>()
  const db = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      if (fields && 'role' in fields) {
        // usersRepository.findRoleById (single-role table supported)
        const roles = opts.rolesByUser ?? {}
        const userIds = Object.keys(roles)
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: async () =>
            userIds.length === 1 && roles[userIds[0]!] ? [{ role: roles[userIds[0]!] }] : [],
        }
        return chain
      }
      // fieldless select = commandsRepository.findById(processedCommands)
      let matchId: string | undefined
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: (predicate: unknown) => {
          const bound = (predicate as { queryChunks?: unknown[] })?.queryChunks
          if (Array.isArray(bound)) {
            for (const chunk of bound) {
              const value = (chunk as { value?: unknown })?.value
              if (typeof value === 'string' && rows.has(value)) matchId = value
            }
          }
          return chain
        },
        limit: async () => {
          const row = matchId ? rows.get(matchId) : undefined
          return row ? [row] : []
        },
      }
      return chain
    }),
    insert: vi.fn((table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        const tracked = table === processedCommands
        const key = String(v.id ?? '')
        if (tracked) rows.set(key, { ...v })
        // Real drizzle insert builders are thenable; a decorated Promise keeps
        // `await builder` and `builder.onConflictDoUpdate(...)` working without
        // a hand-rolled thenable (oxlint unicorn/no-thenable).
        const builder = Promise.resolve([]) as Promise<unknown> & {
          onConflictDoUpdate?: (args: {
            target: unknown
            set: Record<string, unknown>
          }) => Promise<unknown[]>
        }
        if (tracked) {
          builder.onConflictDoUpdate = async ({ set }) => {
            rows.set(key, { ...v, ...rows.get(key), ...set })
            return []
          }
        }
        return builder
      },
    })),
  } as unknown as Database
  return { db, rows }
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

    it('gates source sync: it carries an authenticated user, not a machine identity', async () => {
      // Round 5 root landing. The only producer of source 'sync' in the tree is
      // sync.service.ts:235, reached solely from POST /api/admin/sync/push
      // (auth: true, no role check), and it stamps the *caller's* userId. The
      // exemption this case used to assert let a viewer-role device author
      // createEntry/updateEntry/deleteEntry past the boundary that
      // POST /api/admin/commands enforces for the same person.
      const denied = await executeCommand(
        { db: makeRoleDb({}), actor: { userId: 'user1', source: 'sync' }, actorRole: 'viewer' },
        envelope({ actor: { userId: 'user1', source: 'sync' } })
      )
      expect(denied.status).toBe('failed')
      expect(denied.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      const allowed = await executeCommand(
        { db: makeRoleDb({}), actor: { userId: 'user1', source: 'sync' }, actorRole: 'editor' },
        envelope({ actor: { userId: 'user1', source: 'sync' } })
      )
      expect(allowed.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })
  })

  describe('boundary tenant role (ctx.actorTenantId/actorTenantRole)', () => {
    const tenantCtx = (overrides: Partial<CommandContext> = {}): CommandContext => ({
      db: makeRoleDb({ rolesByUser: { user1: 'viewer' } }),
      actor: { userId: 'user1', source: 'admin' },
      tenantScope: 'tenant-1',
      actorTenantId: 'tenant-1',
      actorTenantRole: 'owner',
      ...overrides,
    })

    it('allows a persisted global viewer who is tenant owner', async () => {
      const result = await executeCommand(tenantCtx(), envelope())
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })

    it('allows a boundary global viewer with tenant editor role', async () => {
      const result = await executeCommand(
        tenantCtx({ actorRole: 'viewer', actorTenantRole: 'editor' }),
        envelope()
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })

    it('allows sync push for a tenant editor carrying only the global viewer role', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { user1: 'viewer' } }),
        actor: { userId: 'user1', source: 'sync' },
        tenantScope: 'tenant-1',
        actorTenantId: 'tenant-1',
        actorTenantRole: 'editor',
      }
      const result = await executeCommand(
        ctx,
        envelope({ actor: { userId: 'user1', source: 'sync' } })
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })

    it('denies when the tenant role was resolved for a different tenant', async () => {
      const result = await executeCommand(tenantCtx({ actorTenantId: 'tenant-2' }), envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('denies tenant viewer/member membership roles', async () => {
      for (const actorTenantRole of ['viewer', 'member']) {
        const result = await executeCommand(tenantCtx({ actorTenantRole }), envelope())
        expect(result.status).toBe('failed')
        expect(result.error?.code).toBe('FORBIDDEN')
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('ignores a tenant role when no tenant scope is bound', async () => {
      const result = await executeCommand(tenantCtx({ tenantScope: undefined }), envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('allows a custom tenant role holding a TenantAdminApi mutate grant', async () => {
      const result = await executeCommand(tenantCtx({ actorTenantRole: 'support-lead' }), envelope())
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
      expect(rbacService.getEffectivePermissions).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'support-lead'
      )
      expect(mockGetEffectivePermissions).toHaveBeenCalled()
    })

    it('denies a custom tenant role without grants', async () => {
      const result = await executeCommand(tenantCtx({ actorTenantRole: 'auditor' }), envelope())
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })
  })

  describe('internal / system flows stay exempt', () => {
    it('keeps the machine scheduler exempt even with a viewer role present', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({}),
        actor: { userId: 'user1', source: 'scheduler' },
        actorRole: 'viewer',
      }
      const result = await executeCommand(
        ctx,
        envelope({ actor: { userId: 'user1', source: 'scheduler' } })
      )
      expect(result.status).toBe('success')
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

    it('denies a non-queryable db harness unless the context explicitly opts in as trustedInternal', async () => {
      // R2-D4: the old behavior inferred trust from a missing db.select
      // capability probe. The exemption is now explicit: contexts without a
      // resolvable role are denied unless ctx.trustedInternal === true.
      const insertValues = vi.fn().mockReturnThis()
      const harnessCtx: CommandContext = {
        db: { insert: vi.fn().mockReturnValue({ values: insertValues }) } as unknown as Database,
        actor: { userId: 'user1', source: 'admin' },
      }
      const denied = await executeCommand(harnessCtx, envelope())
      expect(denied.status).toBe('failed')
      expect(denied.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      const trusted = await executeCommand(
        { ...harnessCtx, trustedInternal: true },
        envelope()
      )
      expect(trusted.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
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

  describe('R2 transaction sub-envelope actor integrity', () => {
    const editorCtx = (db: Database): CommandContext => ({
      db,
      actor: { userId: 'user1', source: 'admin' },
      actorRole: 'editor',
    })

    // R2-D1 (flagship): the sub-envelope actor must not be caller-controlled.
    // Pre-fix the sub claimed { userId: 'system', source: 'sync' }, the
    // sub-envelope gate skipped it as an internal machine source, and the
    // mutation executed while the audit row was attributed to 'system'.
    it('denies a transaction whose sub-command claims a machine actor (source sync) under an editor parent', async () => {
      const ctx = editorCtx(makeRoleDb({ rolesByUser: { user1: 'editor' } }))
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          payload: {
            commands: [envelope({ actor: { userId: 'system', source: 'sync' } })],
          },
        })
      )
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('rejects sub-envelope entries that are not valid command envelopes with VALIDATION_ERROR', async () => {
      const ctx = editorCtx(makeRoleDb({}))
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          payload: {
            // No payload object: not a valid command envelope.
            commands: [{ type: 'createEntry', actor: { userId: 'user1', source: 'admin' } }],
          },
        })
      )
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('normalizes sub-envelope identity to the parent actor for execution and audit rows', async () => {
      const { db, rows } = makeProcessedStoreDb()
      const ctx = editorCtx(db)
      const result = await executeCommand(
        ctx,
        envelope({
          type: 'transaction',
          payload: {
            // Sub carries no actor: normalization must fill the parent's.
            commands: [{ type: 'createEntry', payload: { collectionId: 'c1' } }],
          },
        })
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
      const subRow = [...rows.values()].find((r) => r.commandType === 'createEntry')
      expect(subRow).toBeDefined()
      expect(subRow?.actor).toEqual({ userId: 'user1', source: 'admin' })
    })

    // R2-D2: the transaction path reserves the idempotency slot as 'pending'
    // before the sub-envelope gate. Every early return must terminalize it,
    // or the key sticks at CONCURRENT_REQUEST forever.
    it('terminalizes the reserved slot after a denied transaction; the retry is not CONCURRENT_REQUEST', async () => {
      const { db, rows } = makeProcessedStoreDb()
      const ctx = editorCtx(db)
      const txEnvelope = envelope({
        type: 'transaction',
        idempotencyKey: 'tx-key-1',
        payload: {
          commands: [envelope({ actor: { userId: 'system', source: 'sync' } })],
        },
      })
      const first = await executeCommand(ctx, txEnvelope)
      expect(first.status).toBe('failed')
      expect(first.error?.code).toBe('FORBIDDEN')
      expect(rows.get('idem_tx-key-1')?.status).toBe('failed')

      const second = await executeCommand(ctx, txEnvelope)
      expect(second.status).toBe('failed')
      expect(second.error?.code).toBe('FORBIDDEN')
      expect(second.error?.code).not.toBe('CONCURRENT_REQUEST')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('terminalizes the reserved slot after a transaction validation failure', async () => {
      const { db, rows } = makeProcessedStoreDb()
      const ctx = editorCtx(db)
      const txEnvelope = envelope({
        type: 'transaction',
        idempotencyKey: 'tx-key-2',
        payload: { commands: [] },
      })
      const first = await executeCommand(ctx, txEnvelope)
      expect(first.status).toBe('failed')
      expect(first.error?.code).toBe('VALIDATION_ERROR')
      expect(rows.get('idem_tx-key-2')?.status).toBe('failed')

      const second = await executeCommand(ctx, txEnvelope)
      expect(second.status).toBe('failed')
      expect(second.error?.code).toBe('VALIDATION_ERROR')
      expect(second.error?.code).not.toBe('CONCURRENT_REQUEST')
    })

    // R2-D3: the HTTP boundary (api-security.plugin.ts) grants on
    // isSuperAdminByEmail; the engine must honor the same signal.
    it('grants an email-configured super admin whose persisted role is viewer', async () => {
      const ctx: CommandContext = {
        db: makeRoleDb({ rolesByUser: { user1: 'viewer' } }),
        actor: { userId: 'user1', source: 'admin' },
        actorSuperAdminByEmail: true,
      }
      const result = await executeCommand(ctx, envelope())
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })
  })
})