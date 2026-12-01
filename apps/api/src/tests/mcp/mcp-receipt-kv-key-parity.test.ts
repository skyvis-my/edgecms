/**
 * MCP PREVIEW-RECEIPT KV KEY PARITY
 *
 * The preview-receipt service builds its KV key with ONE rule
 * (`tenantId ? `${tenantId}:preview_receipt:${id}` : `preview_receipt:${id}``)
 * at three sites: mint-write, mark-consumed, verify-read. MCP minted and
 * verified with the resolved scope `ctx.tenantScope ?? 'global'` but marked the
 * receipt consumed with the RAW `ctx.tenantScope`. For an un-prefixed MCP caller
 * (mcp.controller.ts sets `tenantScope: tenantCtx?.tenant.id`, which is
 * `undefined` off the `/api/tenants/:tenantSlug` mount) the consumed flag landed
 * on `preview_receipt:rcpt_x` while verify read `global:preview_receipt:rcpt_x`.
 * The orphaned write made cross-isolate replay protection silently degrade to
 * the in-process memoryReceiptStore, which lives only inside one Worker isolate.
 *
 * Hypotheses pinned here:
 *  H1: for an unscoped caller, the key the consumed flag is WRITTEN to is not
 *      byte-identical to the key the verification READS (and the mint wrote).
 *  H2: with the memory store cleared (simulating a second isolate — KV is the
 *      only cross-isolate authority), replaying an executed receipt must still
 *      be rejected. H1's orphaned write makes this pass pre-fix.
 *  H3: a scoped caller already lands all three operations on one key; the fix
 *      must not shift it.
 *
 * The fix resolves the scope once (`mcpReceiptScope(ctx)`) and uses it at mint,
 * verify and mark-consumed. It stays inside the
 * mcp-server.security.test.ts:137 contract: the value is still derived ONLY
 * from ctx.tenantScope — that test pins that caller-supplied args.tenantId is
 * never consulted; it does not require forwarding `undefined` raw. The key
 * format is unchanged, so no receipt migration is involved.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '@/commands/engine'
import type { CommandResult } from '@edgecms/schemas/commands'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findAll: vi.fn(), findBySlug: vi.fn(), findById: vi.fn() },
}))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findAll: vi.fn(), findById: vi.fn() },
}))

const { processMcpMessage } = await import(
  `../../mcp/mcp-server?lane=mcp-key-parity&bypass=${Date.now()}`
)
const { __resetPreviewReceiptStoreForTests } = await import(
  '../../ai/preview-receipt.service'
)

const USER_ID = 'mcp-key-parity-user'
const COLLECTOR_SLUG = 'key-parity-collector'

interface RecordingKv {
  namespace: KVNamespace
  reads: string[]
  writes: string[]
  store: Map<string, string>
  resetOps(): void
}

/** KV fake that records EVERY get/put key, byte for byte. */
function createRecordingKv(): RecordingKv {
  const store = new Map<string, string>()
  const reads: string[] = []
  const writes: string[] = []
  const namespace = {
    async get(key: string) {
      reads.push(String(key))
      return store.get(String(key)) ?? null
    },
    async put(key: string, value: string) {
      writes.push(String(key))
      store.set(String(key), String(value))
    },
    async delete(key: string) {
      store.delete(String(key))
    },
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null }
    },
  } as unknown as KVNamespace
  return {
    namespace,
    reads,
    writes,
    store,
    resetOps() {
      reads.length = 0
      writes.length = 0
    },
  }
}

function okResult(title: string): CommandResult {
  return {
    commandId: `cmd_${title}`,
    type: 'createEntry',
    status: 'success',
    data: { id: `entry_${title}`, data: { title } },
    executedAt: new Date().toISOString(),
  }
}

async function callTool(
  ctx: CommandContext,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await processMcpMessage(ctx, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const result = response.result as {
    content: Array<{ text: string }>
    isError?: boolean
  }
  const text = result.content[0]!.text
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    // Verification-failure replies are plain text, not JSON.
    return { rawText: text }
  }
}

function previewArgs() {
  return {
    type: 'createEntry',
    payload: { collectionSlug: COLLECTOR_SLUG, data: { title: 'parity' } },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetPreviewReceiptStoreForTests()
  mockExecuteCommand.mockResolvedValue(okResult('parity'))
})

describe('MCP receipt KV key parity (mint / verify-read / consumed-write)', () => {
  it('H1+H2: unscoped caller (tenantScope undefined) — consumed write lands on the exact key verify reads', async () => {
    const kv = createRecordingKv()
    const ctx: CommandContext = {
      db: {} as Database,
      kv: kv.namespace,
      actor: { userId: USER_ID, source: 'ai' },
      actorRole: 'admin',
      tenantScope: undefined,
    }

    // Mint via the production preview tool.
    const preview = await callTool(ctx, 'edgecms_preview_command', previewArgs())
    const receiptId = preview.previewReceipt as string
    expect(typeof receiptId).toBe('string')
    const mintKey = kv.writes.find((k) => k.includes(receiptId))
    expect(mintKey).toBeDefined()
    expect(mintKey).toBe(`global:preview_receipt:${receiptId}`)

    // Execute: verification reads, then the consumed flag is written.
    kv.resetOps()
    const executed = await callTool(ctx, 'edgecms_execute_command', {
      previewReceipt: receiptId,
    })
    expect(executed.status).toBe('success')

    const verifyReadKey = kv.reads.find((k) => k.includes(receiptId))
    const consumedWriteKey = kv.writes[kv.writes.length - 1]
    expect(verifyReadKey).toBeDefined()
    expect(consumedWriteKey).toBeDefined()
    // The consumed flag must be written byte-identically to the key the
    // verification READS (which is the key the mint WROTE). Pre-fix this is
    // `preview_receipt:<id>` — a key nobody reads — while both other sites use
    // `global:preview_receipt:<id>`.
    expect(consumedWriteKey).toBe(verifyReadKey)
    expect(consumedWriteKey).toBe(mintKey)

    // The flagged record must be readable at that key and carry the flag.
    const stored = JSON.parse(kv.store.get(verifyReadKey!) ?? 'null') as {
      consumedAt?: string
    } | null
    expect(stored?.consumedAt).toBeTruthy()

    // H2: a SECOND ISOLATE (memory store cleared — the in-process fallback that
    // has been hiding this bug is gone) must still reject the replay, because
    // KV is the cross-isolate authority.
    __resetPreviewReceiptStoreForTests()
    kv.resetOps()
    const replay = await callTool(ctx, 'edgecms_execute_command', {
      previewReceipt: receiptId,
    })
    expect(replay).not.toHaveProperty('status', 'success')
    expect(JSON.stringify(replay)).toContain('already been executed')
    // dry-run preview (1) + first execution (1); the replay never re-ran the mutation.
    // executeCommand(ctx, envelope) => the envelope is arg index 1.
    const applyingCalls = mockExecuteCommand.mock.calls.filter(
      (args) => (args[1] as { dryRun?: boolean } | undefined)?.dryRun !== true
    )
    expect(applyingCalls.length).toBe(1)
  })

  it('H3: scoped caller — all three sites keep landing on one key', async () => {
    const kv = createRecordingKv()
    const ctx: CommandContext = {
      db: {} as Database,
      kv: kv.namespace,
      actor: { userId: USER_ID, source: 'ai' },
      actorRole: 'admin',
      tenantScope: 'tenant-a',
    }

    const preview = await callTool(ctx, 'edgecms_preview_command', previewArgs())
    const receiptId = preview.previewReceipt as string
    const expectedKey = `tenant-a:preview_receipt:${receiptId}`
    expect(kv.writes).toContain(expectedKey)

    kv.resetOps()
    const executed = await callTool(ctx, 'edgecms_execute_command', {
      previewReceipt: receiptId,
    })
    expect(executed.status).toBe('success')

    expect(kv.reads.filter((k) => k.includes(receiptId))).toEqual([expectedKey, expectedKey])
    const consumedWrites = kv.writes.filter((k) => k.includes(receiptId))
    expect(consumedWrites.length).toBeGreaterThan(0)
    for (const key of consumedWrites) expect(key).toBe(expectedKey)

    __resetPreviewReceiptStoreForTests()
    const replay = await callTool(ctx, 'edgecms_execute_command', {
      previewReceipt: receiptId,
    })
    expect(JSON.stringify(replay)).toContain('already been executed')
  })
})
