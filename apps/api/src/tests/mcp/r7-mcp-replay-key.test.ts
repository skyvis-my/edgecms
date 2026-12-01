/**
 * ROUND 7 FINDING 1 (MCP half) — `edgecms_execute_command` rebuilt its execution
 * envelopes without an `idempotencyKey`, so a retry of one reviewed MCP preview
 * re-ran mutations that had already committed.
 *
 * Verified against the tree before the fix:
 *  - the single-command branch built `{ ...stagedCommand, dryRun: false,
 *    previewReceipt, timestamp }` and nothing else;
 *  - the multi-command branch synthesized a `transaction` parent with no key, so
 *    `handleTransaction` derived no `${key}:${subIndex}` slots either;
 *  - both then fell through to `crypto.randomUUID()` in the engine, which makes
 *    the `processed_commands` ledger blind to the replay;
 *  - the only guard left was `markPreviewReceiptConsumed`, which is best-effort
 *    (preview-receipt.service.ts:188-195 returns false on a KV failure) and, for
 *    an unscoped caller, is even written under a different KV key than the
 *    receipt was minted with.
 *
 * Fix under test: each staged POSITION of the verified receipt gets
 * `ai-cmd:<receiptId>:<index>` — the same derivation `ai.service` uses, through
 * the shared bounded helper in `@/shared/utils/idempotency-key`.
 *
 * Harness: real SQLite (`createRealD1`), the real `executeCommand`, real entry
 * handlers, real preview-receipt minting/verification. Duplicates are counted as
 * ENTRY ROWS and LEDGER ROWS, never as mock call shapes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { collections, entries, processedCommands, user } from '@/database/schema'
import type { Env } from '@/env'
import type { CommandContext } from '@/commands/engine'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  AI_COMMAND_KEY_PREFIX,
} from '@/shared/utils/idempotency-key'

vi.mock('@/shared/schemas/version', () => ({
  entryVersion: { infer: {} as never, array: () => ({ infer: [] as unknown[] }) },
  diffAction: { infer: '' as never },
  versionDiffEntry: { infer: {} as never },
  versionListResponse: { infer: {} as never },
  rollbackResponse: { infer: {} as never },
}))

const { processMcpMessage } = await import(
  `../../mcp/mcp-server?lane=r7mcp&bypass=${Date.now()}`
)
const { __resetPreviewReceiptStoreForTests, createPreviewReceipt } = await import(
  '../../ai/preview-receipt.service'
)

const TENANT = 'r7-mcp-tenant'
const USER_ID = 'r7-mcp-user'
const COL = 'r7-mcp-col'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database
let kvStore: Map<string, string>
let kv: KVNamespace
let ctx: CommandContext

function makeKv(store: Map<string, string>): KVNamespace {
  return {
    async get(key: string) {
      return store.get(String(key)) ?? null
    },
    async put(key: string, value: string) {
      store.set(String(key), String(value))
    },
    async delete(key: string) {
      store.delete(String(key))
    },
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null }
    },
  } as unknown as KVNamespace
}

/**
 * The state the finding describes: the tool answered the caller, but the
 * receipt-consumption write never reached the retry (KV put lost / a different
 * isolate). The mutations themselves DID commit.
 */
function forceReceiptUnconsumed(receiptId: string) {
  for (const [key, raw] of kvStore) {
    if (!key.includes(receiptId)) continue
    const record = JSON.parse(raw) as { consumedAt?: string }
    delete record.consumedAt
    kvStore.set(key, JSON.stringify(record))
  }
}

async function callTool(name: string, args: Record<string, unknown>) {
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
  return { payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>, result }
}

async function entryTitles() {
  const rows = await db.select({ data: entries.data }).from(entries).all()
  return rows.map((row) => String((row.data as { title?: string })?.title ?? ''))
}

async function ledgerIds() {
  const rows = await db.select({ id: processedCommands.id }).from(processedCommands).all()
  return rows.map((row) => String(row.id))
}

function createCmd(title: string): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: { collectionId: COL, data: { title } },
    actor: { userId: USER_ID, source: 'ai' },
    timestamp: NOW,
  }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kvStore = new Map()
  kv = makeKv(kvStore)
  __resetPreviewReceiptStoreForTests()
  ctx = {
    db,
    kv,
    env: {} as Env,
    actor: { userId: USER_ID, source: 'ai' },
    actorRole: 'admin',
    tenantScope: TENANT,
  }

  await db.insert(user).values({
    id: USER_ID,
    email: 'r7-mcp@example.com',
    name: 'R7 MCP',
    role: 'admin',
    emailVerified: true,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
  await db.insert(collections).values({
    id: COL,
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts-r7-mcp',
    fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
    supportedLocales: ['en'],
    defaultLocale: 'en',
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
})

afterEach(() => harness?.close())

describe('R7 MCP execute must be ledger-guarded, not receipt-guarded', () => {
  it('A: replaying a single-command MCP preview does not create a second entry', async () => {
    const preview = await callTool('edgecms_preview_command', {
      type: 'createEntry',
      payload: { collectionId: COL, data: { title: 'MCP Alpha' } },
    })
    const receiptId = preview.payload.previewReceipt as string
    expect(typeof receiptId).toBe('string')
    expect(await entryTitles()).toEqual([])

    const first = await callTool('edgecms_execute_command', { previewReceipt: receiptId })
    expect(first.payload.status).toBe('success')
    expect(await entryTitles()).toEqual(['MCP Alpha'])

    forceReceiptUnconsumed(receiptId)
    const replay = await callTool('edgecms_execute_command', { previewReceipt: receiptId })

    // Same slot => the ledger answers the replay instead of the handler.
    expect(await entryTitles()).toEqual(['MCP Alpha'])
    expect(replay.payload.commandId).toBe(first.payload.commandId)
    // `idempotencyCommandId` namespaces by ctx.syncChannel (engine.ts:1286), not
    // by ctx.tenantScope, so an MCP run without a sync channel lands on the bare
    // `idem_<key>` id. Cross-tenant collision is still impossible: the receipt id
    // is a server-minted uuid that `verifyPreviewReceipt` binds to one tenant.
    expect(await ledgerIds()).toContain(`idem_${AI_COMMAND_KEY_PREFIX}:${receiptId}:0`)
  })

  it('B: the reserved slot is receipt-scoped, positional and inside the shared bound', async () => {
    const receipt = await createPreviewReceipt({
      commands: [createCmd('One'), createCmd('Two')],
      userId: USER_ID,
      tenantId: TENANT,
      kv,
    })

    const run = await callTool('edgecms_execute_command', { previewReceipt: receipt.receiptId })
    expect(run.payload.status).toBe('success')
    expect(await entryTitles()).toEqual(['One', 'Two'])

    const ids = await ledgerIds()
    const keyed = ids.filter((id) => id.includes(`idem_${AI_COMMAND_KEY_PREFIX}:`))
    // The synthesized transaction parent plus one slot per sub-command.
    expect(keyed.sort()).toEqual(
      [
        `${receipt.receiptId}:0`,
        `${receipt.receiptId}:0:0`,
        `${receipt.receiptId}:0:1`,
      ].map((suffix) => `idem_${AI_COMMAND_KEY_PREFIX}:${suffix}`)
    )
    for (const id of keyed) {
      const key = id.replace(/^.*idem_/, '')
      expect(key.length).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
    }
  })

  it('C: replaying a multi-command (transaction) preview does not re-apply the prefix', async () => {
    const receipt = await createPreviewReceipt({
      commands: [createCmd('Tx One'), createCmd('Tx Two')],
      userId: USER_ID,
      tenantId: TENANT,
      kv,
    })

    const run = await callTool('edgecms_execute_command', { previewReceipt: receipt.receiptId })
    expect(run.payload.status).toBe('success')
    expect(await entryTitles()).toEqual(['Tx One', 'Tx Two'])

    forceReceiptUnconsumed(receipt.receiptId)
    const replay = await callTool('edgecms_execute_command', { previewReceipt: receipt.receiptId })
    expect(replay.payload.status).toBe('success')

    expect(await entryTitles()).toEqual(['Tx One', 'Tx Two'])
    // A replayed success is answered from the ledger: the sub handlers did not
    // run again, so the original per-sub result bodies came back verbatim.
    expect(await ledgerIds().then((ids) => ids.filter((id) => id.includes('idem_')).length)).toBe(3)
  })

  it('D: two intentionally identical staged commands both apply', async () => {
    const receipt = await createPreviewReceipt({
      commands: [createCmd('Same'), createCmd('Same')],
      userId: USER_ID,
      tenantId: TENANT,
      kv,
    })

    const run = await callTool('edgecms_execute_command', { previewReceipt: receipt.receiptId })
    expect(run.payload.status).toBe('success')
    // A content-derived key would answer the second slot from the first row and
    // silently drop a mutation the reviewer approved.
    expect(await entryTitles()).toEqual(['Same', 'Same'])
  })

  it('E: edgecms_preview_command stays keyless and reserves no ledger slot', async () => {
    const preview = await callTool('edgecms_preview_command', {
      type: 'createEntry',
      payload: { collectionId: COL, data: { title: 'Preview only' } },
    })
    expect(preview.payload.status).toBe('dry_run')
    expect(await entryTitles()).toEqual([])

    // Nothing keyed was terminalized: a keyed preview would occupy the apply's
    // slot and answer the real execution with the cached diff.
    const ids = await ledgerIds()
    expect(ids.some((id) => id.includes('idem_'))).toBe(false)
    expect(ids.some((id) => id.includes(AI_COMMAND_KEY_PREFIX))).toBe(false)

    const receiptId = preview.payload.previewReceipt as string
    const applied = await callTool('edgecms_execute_command', { previewReceipt: receiptId })
    expect(applied.payload.status).toBe('success')
    expect(await entryTitles()).toEqual(['Preview only'])
  })

  it('F: a key staged inside the receipt can never survive into execution', async () => {
    // The receipt record is the trust boundary: ai.service strips model-set sub
    // keys, but a receipt minted by another surface (an HTTP dry-run of a keyed
    // envelope) can still carry one. MCP must own the slot it executes under.
    const keyedCmd: CommandEnvelope = {
      ...createCmd('Staged key'),
      idempotencyKey: 'caller-chosen-key',
    }
    const receipt = await createPreviewReceipt({
      commands: [keyedCmd],
      userId: USER_ID,
      tenantId: TENANT,
      kv,
    })

    const run = await callTool('edgecms_execute_command', { previewReceipt: receipt.receiptId })
    expect(run.payload.status).toBe('success')
    expect(await entryTitles()).toEqual(['Staged key'])
    const ids = await ledgerIds()
    expect(ids.some((id) => id.includes('caller-chosen-key'))).toBe(false)
    expect(ids).toContain(`idem_${AI_COMMAND_KEY_PREFIX}:${receipt.receiptId}:0`)
  })
})
