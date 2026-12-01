/**
 * R3 lane `r3-ai-txn-receipt` — AI transaction preview-receipt seam.
 *
 * These tests drive the REAL `executeCommand` (no `@/commands/engine` mock) and
 * the REAL minting/verification functions in `@/ai/preview-receipt.service`.
 * Only the two data boundaries are faked:
 *   - `@/commands/commands.repository`: an in-memory `processed_commands` slot
 *     map, so the idempotency-slot arithmetic that D2 pins is actually
 *     exercised (the sibling suites use an insert-only double that cannot
 *     answer `findById`, which is exactly why the parent/sub slot collision was
 *     invisible to them).
 *   - `@/users/users.repository`: role resolution, so the per-sub authorize
 *     loop can be observed by call count.
 * Handlers and side-effect modules (diff, cache, sync, plugins) are stubbed as
 * in src/commands/engine.ai-receipt.test.ts and
 * src/tests/commands/engine.actor-integrity.test.ts.
 *
 * Defects covered (see /private/tmp/edgecms-rounds/r3-fixes/r3-ai-txn-receipt.md):
 *   D1 minting hashed `[transactionParent]` while the engine verified the
 *      normalized SUB array (engine.ts:1332) -> every AI transaction with a
 *      preview receipt returned INVALID_PREVIEW_RECEIPT.
 *   D2 sub-commands fell back to `ctx.idempotencyKey` (engine.ts:906) and
 *      reused the parent `idem_<key>` slot -> IDEMPOTENCY_CONFLICT.
 *   D3 a model-owned `dryRun`/`idempotencyKey` on a sub survived
 *      `withServerActor` (ai.service.ts:341) and engine.ts:1356 did not treat a
 *      non-`success` terminal status as failure.
 *   D4 the replay path returned on partial failure before
 *      `markPreviewReceiptConsumed` (ai.service.ts:443-455) -> live receipt.
 */
import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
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

/** In-memory `processed_commands` primary key space. */
type Slot = {
  id: string
  commandType: string
  payload: unknown
  status: 'success' | 'failed' | 'dry_run' | 'pending'
  result: Record<string, unknown> | null
  executedAt: string
}
let slots: Map<string, Slot>

mock.module('@/commands/commands.repository', () => ({
  commandsRepository: {
    async findById(_db: unknown, commandId: string) {
      return slots.get(commandId) ?? null
    },
    // R6-E-D: reservation is a plain INSERT, so a slot that already exists
    // conflicts instead of being rewritten. The engine's collision handling depends
    // on this throw; without it the double would model the pre-fix upsert.
    async reserveCommandSlot(params: { commandId: string; envelope: CommandEnvelope }) {
      if (slots.has(params.commandId)) {
        throw new Error('UNIQUE constraint failed: processed_commands.id')
      }
      slots.set(params.commandId, {
        id: params.commandId,
        commandType: params.envelope.type,
        payload: params.envelope.payload,
        status: 'pending',
        result: null,
        executedAt: new Date().toISOString(),
      })
    },
    async insertProcessedCommand(params: {
      commandId: string
      envelope: CommandEnvelope
      status: Slot['status']
      result?: Record<string, unknown> | null
    }) {
      const existing = slots.get(params.commandId)
      // Mirrors commands.repository.ts:45-61: a terminal outcome is never
      // overwritten by another terminal outcome.
      if (existing && existing.status !== 'pending' && params.status !== existing.status) {
        return
      }
      slots.set(params.commandId, {
        id: params.commandId,
        commandType: params.envelope.type,
        payload: params.envelope.payload,
        status: params.status,
        result: params.result ?? null,
        executedAt: new Date().toISOString(),
      })
    },
    async insertAuditEntries() {},
    async insertChangeLogEntries() {},
  },
}))

const mockFindRoleById = vi.fn()
mock.module('@/users/users.repository', () => ({
  usersRepository: {
    findRoleById: (...args: unknown[]) => mockFindRoleById(...args),
    findFirstUserId: vi.fn().mockResolvedValue('user1'),
  },
}))

// LLM boundary only: these suites must never depend on model output shape, and
// `generateText` is what feeds the transaction tool arguments that D3 pins.
mock.module('ai', () => ({
  generateText: vi.fn(),
  tool: vi.fn((opts) => opts),
  jsonSchema: vi.fn((opts) => opts),
}))

mock.module('@/ai/providers/registry', () => ({
  getModel: vi.fn(() => ({
    doGenerate: vi.fn(),
    specificationVersion: 'v1' as const,
    provider: 'test-provider',
    modelId: 'test-model',
  })),
}))

mock.module('@/ai/context/context-builder', () => ({
  buildContextPackFromDb: vi.fn(async () => ({ collections: [], locale: 'en' })),
}))

import {
  handleCreateEntry,
  handleUpdateEntry,
} from '@/commands/handlers/entry-handlers'
import { handlePublishNow } from '@/commands/handlers/publishing-handlers'
import { eventBus } from '@/webhooks/event-bus'
import {
  __resetPreviewReceiptStoreForTests,
  createPreviewReceipt,
  getPreviewReceipt,
  verifyPreviewReceipt,
} from '@/ai/preview-receipt.service'

// Real engine, real receipt service — no engine mock anywhere in this file.
const { executeCommand } = await import(`@/commands/engine?bypass=${Date.now()}`)

// ai.service must also see the real engine (it imports @/commands/engine).
const { executeGeneratedCommands } = await import(`@/ai/ai.service?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>
const mockUpdateEntry = handleUpdateEntry as unknown as ReturnType<typeof vi.fn>
const mockPublishNow = handlePublishNow as unknown as ReturnType<typeof vi.fn>

const USER = 'user1'
const SERVER_ACTOR: CommandEnvelope['actor'] = { userId: USER, source: 'ai' }

const db = {
  insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue([]) }),
} as unknown as Database

const mockEnv = { AI_MODEL_MID: 'test-model' } as unknown as Env

/** One `transaction` tool call, with subs as the model emitted them. */
function modelTransactionResponse(subs: Record<string, unknown>[], text = 'staged transaction') {
  return {
    text,
    steps: [
      {
        stepType: 'initial',
        text: '',
        toolCalls: [
          {
            toolCallId: 'call-tx-1',
            toolName: 'transaction',
            args: { commands: subs },
            toolResults: [],
            finishReason: 'tool-calls',
            usage: { promptTokens: 1, completionTokens: 1 },
            warnings: [],
          },
        ],
      },
    ],
    finishReason: 'stop',
    usage: { promptTokens: 1, completionTokens: 1 },
    warnings: [],
  }
}

/**
 * A sub-envelope as the transaction tool accepts it (full `commandEnvelope`)
 * with the execution/identity fields the model is not allowed to own.
 */
function modelSub(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'tx sub' } },
    actor: { userId: 'someone-else', source: 'sync' },
    timestamp: new Date().toISOString(),
    dryRun: true,
    idempotencyKey: 'model-key',
    ...overrides,
  }
}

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

describe('AI transaction preview receipts against the real engine', () => {
  let ctx: CommandContext

  beforeEach(() => {
    vi.clearAllMocks()
    slots = new Map()
    __resetPreviewReceiptStoreForTests()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    mockCreateEntry.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockUpdateEntry.mockResolvedValue({ success: true, data: { id: 'e2' }, auditEntries: [] })
    mockPublishNow.mockResolvedValue({ success: true, data: { id: 'e1' }, auditEntries: [] })
    mockFindRoleById.mockResolvedValue('admin')
    ctx = {
      db,
      actor: SERVER_ACTOR,
      trustedInternal: true,
    }
  })

  // -------------------------------------------------------------------------
  // D1
  // -------------------------------------------------------------------------
  it('D1: executes an AI transaction whose receipt was minted over the parent envelope (single sub)', async () => {
    const staged = transactionEnvelope([sub()])
    const receipt = await createPreviewReceipt({ commands: [staged], userId: USER })

    const result = await executeCommand(ctx, {
      ...staged,
      previewReceipt: receipt.receiptId,
    })

    expect(result.status).toBe('success')
    expect(result.error?.code).toBeUndefined()
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('D1: executes an AI transaction whose receipt was minted over the parent envelope (multi sub)', async () => {
    const staged = transactionEnvelope([
      sub(),
      sub({ type: 'publishNow', payload: { entryId: 'e1' } }),
      sub({ type: 'updateEntry', payload: { entryId: 'e2', data: { title: 'renamed' } } }),
    ])
    const receipt = await createPreviewReceipt({ commands: [staged], userId: USER })

    const result = await executeCommand(ctx, {
      ...staged,
      previewReceipt: receipt.receiptId,
    })

    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
    expect(mockUpdateEntry).toHaveBeenCalledTimes(1)
    // A successful transaction terminalizes the receipt (engine.ts:1392-1394).
    const replay = await verifyPreviewReceipt({ receiptId: receipt.receiptId, userId: USER })
    expect(replay.valid).toBe(false)
    expect(replay.error).toBe('RECEIPT_ALREADY_USED')
  })

  it('D1: a receipt minted over a parent is still refused when the executed sub plan diverges', async () => {
    const staged = transactionEnvelope([sub(), sub({ type: 'publishNow', payload: { entryId: 'e1' } })])
    const receipt = await createPreviewReceipt({ commands: [staged], userId: USER })

    // Same receipt, different plan: the hash must cover payload.commands, so an
    // unreviewed sub must not be authorized by a reviewed receipt.
    const tampered = transactionEnvelope([
      sub(),
      sub({ type: 'publishNow', payload: { entryId: 'OTHER' } }),
    ])
    const result = await executeCommand(ctx, { ...tampered, previewReceipt: receipt.receiptId })

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()
    expect(mockPublishNow).not.toHaveBeenCalled()
  })

  it('D1: GUARD - a multi-command receipt replayed as one synthetic transaction still verifies (mcp-server.ts:430-460)', async () => {
    // MCP stages N separate commands, then replays them wrapped in a synthetic
    // transaction carrying that batch receipt. Its stored commands ARE the sub
    // list, so this shape must keep verifying after the parent-hash contract lands.
    const cmds: CommandEnvelope[] = [
      sub({ payload: { collectionId: 'c1', data: { title: 'First' } } }),
      sub({ type: 'publishNow', payload: { entryId: 'e1' } }),
    ]
    const receipt = await createPreviewReceipt({ commands: cmds, userId: USER })

    const result = await executeCommand(ctx, {
      type: 'transaction',
      payload: {
        commands: receipt.commands.map((cmd) => ({ ...cmd, dryRun: false, previewReceipt: undefined })),
      },
      dryRun: false,
      previewReceipt: receipt.receiptId,
      actor: SERVER_ACTOR,
      timestamp: new Date().toISOString(),
    })

    expect(result.error?.code).toBeUndefined()
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
  })

  it('D1: keeps the anti-spoof denial and the per-sub authorize loop ahead of execution', async () => {
    // (a) spoofed sub actor is denied even though a receipt covers the exact
    // spoofed staging (engine.ts:1301-1312 runs before receipt verification).
    const spoofed = transactionEnvelope([sub({ actor: { userId: 'system', source: 'sync' } })])
    const spoofedReceipt = await createPreviewReceipt({ commands: [spoofed], userId: USER })
    const spoofedRun = await executeCommand(ctx, {
      ...spoofed,
      previewReceipt: spoofedReceipt.receiptId,
    })
    expect(spoofedRun.status).toBe('failed')
    expect(spoofedRun.error?.code).toBe('FORBIDDEN')
    expect(mockCreateEntry).not.toHaveBeenCalled()

    // (b) the per-sub authorize loop (engine.ts:1322-1327) really runs: with no
    // harness opt-in, role resolution happens once for the parent gate and once
    // per normalized sub.
    const gatedCtx: CommandContext = { db, actor: SERVER_ACTOR }
    const clean = transactionEnvelope([sub(), sub({ type: 'publishNow', payload: { entryId: 'e1' } })])
    const cleanReceipt = await createPreviewReceipt({ commands: [clean], userId: USER })
    const gated = await executeCommand(gatedCtx, { ...clean, previewReceipt: cleanReceipt.receiptId })
    expect(gated.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
    expect(mockFindRoleById).toHaveBeenCalledTimes(3)

    // (c) a denied sub (role without mutate) aborts the whole transaction
    // before any handler runs.
    mockFindRoleById.mockResolvedValue('viewer')
    __resetPreviewReceiptStoreForTests()
    mockCreateEntry.mockClear()
    mockPublishNow.mockClear()
    const blockedReceipt = await createPreviewReceipt({ commands: [clean], userId: USER })
    const blocked = await executeCommand(gatedCtx, { ...clean, previewReceipt: blockedReceipt.receiptId })
    expect(blocked.status).toBe('failed')
    expect(blocked.error?.code).toBe('FORBIDDEN')
    expect(mockCreateEntry).not.toHaveBeenCalled()
    expect(mockPublishNow).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // D2
  // -------------------------------------------------------------------------
  it('D2: executes a REST transaction sent with a top-level Idempotency-Key (sub slots must not reuse the parent slot)', async () => {
    // commands.controller.ts:157 + :171 set the SAME key on the envelope and on
    // ctx for every REST request; the REST actor is an authenticated admin and
    // a REST transaction carries no preview receipt.
    const restActor: CommandEnvelope['actor'] = { userId: USER, source: 'admin' }
    const envelope = transactionEnvelope(
      [
        sub({ actor: restActor }),
        sub({ type: 'publishNow', payload: { entryId: 'e1' }, actor: restActor }),
      ],
      { idempotencyKey: 'k1', actor: restActor }
    )
    const keyedCtx: CommandContext = { ...ctx, idempotencyKey: 'k1' }

    const result = await executeCommand(keyedCtx, envelope)

    expect(result.error?.code).toBeUndefined()
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
    // Parent slot stays authoritative for the transaction; subs get derived keys.
    expect(slots.get('idem_k1')?.commandType).toBe('transaction')
    expect(slots.get('idem_k1')?.status).toBe('success')
    expect([...slots.keys()].sort()).toEqual(['idem_k1', 'idem_k1:0', 'idem_k1:1'])
  })

  it('D2: a keyed transaction retry replays the stored outcome instead of re-executing', async () => {
    const restActor: CommandEnvelope['actor'] = { userId: USER, source: 'admin' }
    const envelope = transactionEnvelope([sub({ actor: restActor })], {
      idempotencyKey: 'k2',
      actor: restActor,
    })
    const keyedCtx: CommandContext = { ...ctx, idempotencyKey: 'k2' }

    const first = await executeCommand(keyedCtx, envelope)
    expect(first.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)

    const second = await executeCommand(keyedCtx, envelope)
    expect(second.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  // -------------------------------------------------------------------------
  // D3 (engine half): non-success terminal statuses must not read as success
  // -------------------------------------------------------------------------
  it('D3: a sub that ends in a non-success terminal status fails the transaction instead of reporting success', async () => {
    const envelope = transactionEnvelope(
      [
        sub(),
        // A dry-run sub mutates nothing: engine.ts:995 returns status 'dry_run'
        // without invoking the handler, so the saga must not claim success.
        sub({ type: 'publishNow', payload: { entryId: 'e1' }, dryRun: true }),
        sub({ type: 'updateEntry', payload: { entryId: 'e2', data: { title: 'x' } } }),
      ],
      // Batch correlation only (no receipt), so this test isolates the status
      // handling from the D1 hash contract.
      { transactionId: 'rcpt_batch-1' }
    )

    const result = await executeCommand(ctx, envelope)

    expect(result.status).toBe('failed')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).not.toHaveBeenCalled()
    // The third sub must not run after the non-success terminal status.
    expect(mockUpdateEntry).not.toHaveBeenCalled()
  })

  it('D3: refuses to consume the receipt when a sub ends in a non-success terminal status', async () => {
    const staged = transactionEnvelope([
      sub(),
      sub({ type: 'publishNow', payload: { entryId: 'e1' }, dryRun: true }),
    ])
    const receipt = await createPreviewReceipt({ commands: [staged], userId: USER })

    const result = await executeCommand(ctx, { ...staged, previewReceipt: receipt.receiptId })
    expect(result.status).toBe('failed')
    // engine.ts:1392 consumes only on full success; the plan is now partially
    // applied, so ai.service must terminalize it (covered in the D4 service test).
    const stored = await getPreviewReceipt(receipt.receiptId)
    expect(stored?.consumedAt).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // D3 (service half): the server owns sub identity/execution fields.
  // Driven through the real staging order (generateCommands -> withServerActor
  // -> createPreviewReceipt -> executeCommand), because stripping AFTER minting
  // would simply hash-diverge: canonicalizeCommandEnvelopes hashes `payload`
  // deeply, which is where payload.commands lives.
  // -------------------------------------------------------------------------
  it('D3: a model-set sub dryRun cannot make an executed transaction report success without mutating', async () => {
    const { generateText } = await import('ai')
    const mockGenerateText = generateText as unknown as ReturnType<typeof vi.fn>
    mockGenerateText.mockResolvedValue(
      modelTransactionResponse([
        modelSub(),
        modelSub({ type: 'publishNow', payload: { entryId: 'e1' } }),
      ])
    )

    const run = await executeGeneratedCommands({
      prompt: 'create an entry and publish it',
      dryRun: false,
      userId: USER,
      env: mockEnv,
      db,
      kv: {} as KVNamespace,
    })

    const stagedSubs = (run.commands[0]?.payload as { commands: CommandEnvelope[] }).commands
    expect(stagedSubs.map((s) => s.dryRun)).toEqual([undefined, undefined])
    // Execution was explicitly requested: every sub must actually run.
    expect(run.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
  })

  it('D3: a model-set duplicate sub idempotencyKey cannot abort the saga mid-way', async () => {
    const { generateText } = await import('ai')
    const mockGenerateText = generateText as unknown as ReturnType<typeof vi.fn>
    mockGenerateText.mockResolvedValue(
      modelTransactionResponse([
        modelSub({ idempotencyKey: 'dup' }),
        modelSub({ type: 'publishNow', payload: { entryId: 'e1' }, idempotencyKey: 'dup' }),
      ])
    )

    const run = await executeGeneratedCommands({
      prompt: 'create an entry and publish it',
      dryRun: false,
      userId: USER,
      env: mockEnv,
      db,
      kv: {} as KVNamespace,
    })

    const stagedSubs = (run.commands[0]?.payload as { commands: CommandEnvelope[] }).commands
    expect(stagedSubs.map((s) => s.idempotencyKey)).toEqual([undefined, undefined])
    expect(stagedSubs.map((s) => s.previewReceipt)).toEqual([undefined, undefined])
    expect(stagedSubs.map((s) => s.transactionId)).toEqual([undefined, undefined])
    expect(run.status).toBe('success')
    expect(run.results?.[0]?.error?.code).toBeUndefined()
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(mockPublishNow).toHaveBeenCalledTimes(1)
    // No model-chosen slot may exist in processed_commands.
    expect(slots.has('idem_dup')).toBe(false)
    expect([...slots.keys()].filter((id) => id.includes('dup'))).toEqual([])
  })

  // -------------------------------------------------------------------------
  // D4
  // -------------------------------------------------------------------------
  it('D4: terminalizes a batch receipt when a replayed batch fails after applying commands', async () => {
    const batch: CommandEnvelope[] = [
      sub({ payload: { collectionId: 'c1', data: { title: 'applied' } } }),
      sub({ type: 'updateEntry', payload: { entryId: 'e2', data: { title: 'boom' } } }),
    ]
    const receipt = await createPreviewReceipt({ commands: batch, userId: USER })
    mockUpdateEntry.mockResolvedValueOnce({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'entry gone' },
    })

    const run = await executeGeneratedCommands({
      previewReceipt: receipt.receiptId,
      dryRun: false,
      userId: USER,
      env: {} as never,
      db,
      kv: {} as KVNamespace,
    })

    expect(run.status).toBe('failed')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)

    // The plan is partially applied (command 1 persisted, D1 has no rollback),
    // so the receipt must not stay replayable.
    const after = await verifyPreviewReceipt({ receiptId: receipt.receiptId, userId: USER })
    expect(after.valid).toBe(false)
    expect(after.error).toBe('RECEIPT_ALREADY_USED')

    mockCreateEntry.mockClear()
    await expect(
      executeGeneratedCommands({
        previewReceipt: receipt.receiptId,
        dryRun: false,
        userId: USER,
        env: {} as never,
        db,
        kv: {} as KVNamespace,
      })
    ).rejects.toThrow(/already been executed|verification failed/i)
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('D4: terminalizes a transaction receipt when the saga fails after persisting subs', async () => {
    const staged = transactionEnvelope([
      sub(),
      sub({ type: 'updateEntry', payload: { entryId: 'e2', data: { title: 'boom' } } }),
    ])
    const receipt = await createPreviewReceipt({ commands: [staged], userId: USER })
    mockUpdateEntry.mockResolvedValueOnce({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'entry gone' },
    })

    const run = await executeGeneratedCommands({
      previewReceipt: receipt.receiptId,
      dryRun: false,
      userId: USER,
      env: {} as never,
      db,
      kv: {} as KVNamespace,
    })

    expect(run.status).toBe('failed')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    const after = await verifyPreviewReceipt({ receiptId: receipt.receiptId, userId: USER })
    expect(after.valid).toBe(false)
    expect(after.error).toBe('RECEIPT_ALREADY_USED')
  })
})
