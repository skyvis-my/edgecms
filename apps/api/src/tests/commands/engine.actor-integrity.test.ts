/**
 * R2-INT-ACTOR (engine side, independent of the AI service):
 *
 * The sibling hardening (commands/engine.ts:238-244, 293-296, 1280-1307) makes
 * `source: 'ai'` the ONLY thing that keeps an AI-originated command inside the
 * executor RBAC gate, and normalizes/denies transaction sub-envelope actors.
 * These tests pin that behavior with a NON-privileged executor context so it is
 * proven independently of apps/api/src/ai/ai.service.ts (whose sanitization is
 * covered by src/ai/ai.service.actor.test.ts):
 *
 *   - `ctx.trustedInternal === true` must NOT launder a spoofed sub-actor: trust
 *     in the harness means "skip the parent's role lookup", it does not mean a
 *     sub-command may execute under `source: 'sync'`/`'scheduler'` or another
 *     userId.
 *   - a receipt whose staged sub-actors diverge from the parent must not be
 *     treated as reviewed (hash integrity covers actor.userId + actor.source,
 *     ai/preview-receipt.service.ts:65-76).
 *
 * Harness conventions copied from src/commands/engine.rbac.test.ts and
 * src/commands/engine.ai-receipt.test.ts (both owned by the R2-D sibling; this
 * file only adds coverage, it does not modify them).
 */
import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { CommandContext } from '@/commands/engine'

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
  handleUpdateEntry,
} from '@/commands/handlers/entry-handlers'
import { handlePublishNow } from '@/commands/handlers/publishing-handlers'
import { eventBus } from '@/webhooks/event-bus'
import {
  createPreviewReceipt,
  verifyPreviewReceipt,
  __resetPreviewReceiptStoreForTests,
  computeCommandsHash,
} from '@/ai/preview-receipt.service'

const { executeCommand } = await import(`@/commands/engine?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>
const mockUpdateEntry = handleUpdateEntry as unknown as ReturnType<typeof vi.fn>
const mockPublishNow = handlePublishNow as unknown as ReturnType<typeof vi.fn>

const USER = 'user1'
const SERVER_ACTOR: CommandEnvelope['actor'] = { userId: USER, source: 'ai' }

function sub(overrides: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'tx sub' } },
    actor: SERVER_ACTOR,
    timestamp: new Date().toISOString(),
    ...overrides,
  }
}

function transactionEnvelope(
  subCommands: CommandEnvelope[],
  overrides: Partial<CommandEnvelope> = {}
): CommandEnvelope {
  return {
    type: 'transaction',
    payload: { commands: subCommands },
    actor: SERVER_ACTOR,
    timestamp: new Date().toISOString(),
    ...overrides,
  }
}

describe('engine transaction actor integrity (server-owned sub actors)', () => {
  let ctx: CommandContext

  beforeEach(() => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    mockCreateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockUpdateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockPublishNow.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    ctx = {
      // Insert-only double: identity cannot be resolved, so the harness opts in
      // explicitly. `actorRole` is deliberately NOT set — this is the exact
      // combination the AI service produces (engine context actor {userId, ai}).
      db: {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockResolvedValue([]),
        }),
      } as unknown as Database,
      actor: SERVER_ACTOR,
      trustedInternal: true,
    }
  })

  it('denies a spoofed machine sub-actor even though ctx.trustedInternal opts the parent in', async () => {
    const result = await executeCommand(
      ctx,
      transactionEnvelope([
        sub({ actor: { userId: 'system', source: 'sync' } }),
        sub({ type: 'publishNow', payload: { entryId: 'e1' }, actor: SERVER_ACTOR }),
      ])
    )

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('FORBIDDEN')
    expect(result.error?.message).toContain('does not match the transaction actor')
    // Nothing ran: not the spoofed sub, not the legitimate sibling sub.
    expect(mockCreateEntry).not.toHaveBeenCalled()
    expect(mockPublishNow).not.toHaveBeenCalled()
  })

  it('denies a sub-envelope that claims another userId under a gated source', async () => {
    const result = await executeCommand(
      ctx,
      transactionEnvelope([sub({ actor: { userId: 'victim-owner', source: 'admin' } })])
    )

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('FORBIDDEN')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('denies a sub-envelope whose actor claim differs from the parent, including an off-enum source', async () => {
    const result = await executeCommand(
      ctx,
      transactionEnvelope([
        sub({ actor: { userId: USER, source: 'root' } as unknown as CommandEnvelope['actor'] }),
      ])
    )

    expect(result.status).toBe('failed')
    // The engine checks the actor SHAPE (two strings) and then equality against
    // the parent, not enum membership: 'root' is not a member of
    // commandEnvelope.actor.source yet still reaches the identity comparison and
    // is denied as a mismatch.
    expect(result.error?.code).toBe('FORBIDDEN')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('rejects a server-owned transaction that carries neither a receipt nor batch correlation', async () => {
    // Engine rule for AI sources: mutations must present a verified preview
    // receipt unless they are transaction-correlated batch members.
    const result = await executeCommand(
      ctx,
      transactionEnvelope([sub(), sub({ type: 'publishNow', payload: { entryId: 'e1' } })])
    )
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('executes a server-owned transaction: every sub runs under the parent identity', async () => {
    const result = await executeCommand(
      ctx,
      transactionEnvelope(
        [
          sub(),
          sub({ type: 'publishNow', payload: { entryId: 'e1' }, actor: SERVER_ACTOR }),
        ],
        // Batch correlation, exactly as ai.service.ts stages multi-command runs
        // (previewReceipt stripped, receipt id carried as transactionId).
        { transactionId: 'rcpt_batch-1' }
      )
    )

    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
    // Audit attribution: the sub envelopes the handlers actually received carry
    // the server actor, never a model claim.
    const firstSubCtx = (mockCreateEntry.mock.calls[0] as [CommandContext])[0]
    expect(firstSubCtx.actor).toEqual(SERVER_ACTOR)
  })

  it('does not treat a receipt staged with spoofed sub-actors as reviewed', async () => {
    // The pre-fix ai.service staging shape: the receipt was minted over an
    // envelope whose subs carry a machine source.
    const spoofed = transactionEnvelope([sub({ actor: { userId: 'system', source: 'sync' } })])
    const receipt = await createPreviewReceipt({ commands: [spoofed], userId: USER })
    expect(receipt.commands[0]).toBeDefined()
    const storedSubs = (receipt.commands[0]!.payload as { commands: CommandEnvelope[] }).commands
    expect(storedSubs[0]?.actor).toEqual({ userId: 'system', source: 'sync' })

    // (1) Replaying the spoofed envelope as staged: the engine must not execute
    // it under 'sync'.
    const replay = await executeCommand(
      ctx,
      { ...spoofed, previewReceipt: receipt.receiptId },
    )
    expect(replay.status).toBe('failed')
    expect(replay.error?.code).toBe('FORBIDDEN')
    expect(mockCreateEntry).not.toHaveBeenCalled()

    // (2) Executing the SAME receipt with server-owned subs: the reviewed hash
    // covers actor.userId + actor.source, so a divergent identity is a hash
    // divergence — the spoofed receipt must never authorize the clean payload.
    const sanitizedSubs = (spoofed.payload as { commands: CommandEnvelope[] }).commands.map(
      (s) => ({ ...s, actor: SERVER_ACTOR })
    )
    const sanitized = transactionEnvelope(sanitizedSubs, { previewReceipt: receipt.receiptId })
    const diverged = await executeCommand(ctx, sanitized)
    expect(diverged.status).toBe('failed')
    expect(diverged.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()

    // The spoofed receipt is not consumed by a rejected execution and still
    // hashes what it stored (integrity preserved, fail-closed).
    const verify = await verifyPreviewReceipt({ receiptId: receipt.receiptId, userId: USER })
    expect(verify.valid).toBe(true)
    expect(await computeCommandsHash(receipt.commands)).toBe(receipt.hash)
  })

  it('authorizes a receipt whose staged sub-actors are server-owned (what ai.service now stages)', async () => {
    const sanitized = transactionEnvelope([
      sub(),
      sub({ type: 'publishNow', payload: { entryId: 'e1' }, actor: SERVER_ACTOR }),
    ])
    const receipt = await createPreviewReceipt({ commands: [sanitized], userId: USER })
    for (const s of (receipt.commands[0]!.payload as { commands: CommandEnvelope[] }).commands) {
      expect(s.actor).toEqual(SERVER_ACTOR)
    }

    // Multi-command batches from ai.service strip previewReceipt and correlate
    // via transactionId; the batch receipt was verified by the service itself.
    const viaTransactionId = await executeCommand(
      ctx,
      { ...sanitized, previewReceipt: undefined, transactionId: receipt.receiptId },
    )
    expect(viaTransactionId.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)

    // R3-D1: the transaction receipt hash contract. ai.service mints the receipt
    // over the staged TOP-LEVEL array, i.e. [this parent envelope], so the engine
    // verifies the parent envelope against it instead of the normalized sub list.
    // This used to be reported as a finding (every staged AI transaction died on
    // INVALID_PREVIEW_RECEIPT); it now executes. The sub plan is still bound,
    // because payload.commands is inside the hashed payload and a diverging
    // sub-actor is denied by the spoof check before verification.
    mockCreateEntry.mockClear()
    mockPublishNow.mockClear()
    const viaReceiptId = await executeCommand(
      ctx,
      { ...sanitized, previewReceipt: receipt.receiptId },
    )
    expect(viaReceiptId.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
  })
})
