/**
 * ROUND 7 FINDING 1 (High) — AI-generated commands execute keyless, so a retry
 * after a partial failure duplicates side effects.
 *
 * Verified against the tree (line numbers are current as of this lane):
 *  - `ai.service.ts` rebuilt both execution loops without an `idempotencyKey`
 *    (`SERVER_OWNED_SUB_FIELDS` at :344 strips the model's own key, and the two
 *    `executeCommand` calls at :466/:563 never replace it).
 *  - `engine.ts:1291` / `:1612` then fall back to `crypto.randomUUID()`, so the
 *    `processed_commands` ledger cannot recognise a replay.
 *  - The only remaining guard was the preview receipt, and its consumption is
 *    best-effort: `markPreviewReceiptConsumed` returns false on a KV failure and
 *    `consumeReceiptSafely` (engine.ts:996-1010) only warns. The saga has no
 *    rollback (engine.ts:1888-1889 comment), so a replayed plan re-runs the
 *    committed prefix.
 *
 * The fix under test: each generated command gets a server-derived key of
 * `ai-cmd:<receiptId>:<position>` — POSITION, never content, because two
 * legitimately identical suggestions in one reviewed plan must BOTH apply (the
 * invariant r6y-apply-replay.test.ts:388 pins for the import lane) and because a
 * content hash would collide with that file's hash-based apply cursor.
 *
 * Harness: real SQLite (`createRealD1`), the real `executeCommand`, real entry
 * handlers, real preview-receipt minting/verification, real
 * `processed_commands` ledger. Only the LLM is faked. "Did the replay duplicate
 * work?" is answered by counting ENTRY ROWS and LEDGER ROWS, never by asserting
 * on a mock's call shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { collections, entries, processedCommands, user } from '@/database/schema'
import type { Env } from '@/env'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { IDEMPOTENCY_KEY_MAX_LENGTH } from '@/shared/utils/idempotency-key'

vi.mock('@/shared/schemas/version', () => ({
  entryVersion: { infer: {} as never, array: () => ({ infer: [] as unknown[] }) },
  diffAction: { infer: '' as never },
  versionDiffEntry: { infer: {} as never },
  versionListResponse: { infer: {} as never },
  rollbackResponse: { infer: {} as never },
}))

vi.mock('ai', () => ({
  generateText: vi.fn(),
  tool: vi.fn((opts) => opts),
  jsonSchema: vi.fn((opts) => opts),
}))

vi.mock('@/ai/providers/registry', () => ({
  getModel: vi.fn(() => ({
    doGenerate: vi.fn(),
    specificationVersion: 'v1' as const,
    provider: 'test-provider',
    modelId: 'test-model',
  })),
}))

vi.mock('@/ai/ai.repository', () => ({
  aiRepository: {
    buildContextPack: vi.fn(async () => ({
      collections: [
        {
          id: 'r7-col',
          name: 'Posts',
          slug: 'posts-r7',
          singleton: false,
          fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
          defaultLocale: 'en',
          supportedLocales: ['en'],
        },
      ],
      locale: 'en',
      tenant: { id: 'r7-tenant' },
    })),
  },
}))

vi.mock('@/plugins/plugin-registry', () => ({
  pluginRegistry: {
    execute: vi.fn(),
    register: vi.fn(),
    clear: vi.fn(),
    setHookTimeoutMs: vi.fn(),
    getHookTimeoutMs: vi.fn().mockReturnValue(250),
  },
}))

vi.mock('@/plugins/plugin-loader', () => ({
  getLoadedPluginAiTools: vi.fn(() => []),
  loadPlugins: vi.fn(),
  getLoadedPlugins: vi.fn().mockReturnValue([]),
  parsePluginConfig: vi.fn().mockReturnValue([]),
  createLoadedPluginRoutesController: vi.fn(),
}))

const { executeGeneratedCommands } = await import(
  `../../ai/ai.service?lane=r7key&bypass=${Date.now()}`
)
const { __resetPreviewReceiptStoreForTests } = await import('../../ai/preview-receipt.service')
const { generateText } = await import('ai')
const mockGenerateText = generateText as unknown as ReturnType<typeof vi.fn>

const TENANT = 'r7-tenant'
const USER_ID = 'r7-user'
const COL = 'r7-col'
const MISSING_COL = 'r7-collection-that-does-not-exist'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database
let kvStore: Map<string, string>
let kv: KVNamespace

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
 * Simulate the state the finding describes: the Worker reported failure, the
 * receipt-consumption write never became visible to the retry (KV put lost /
 * another isolate / another region). The plan itself DID commit.
 */
function forceReceiptUnconsumed(receiptId: string) {
  for (const [key, raw] of kvStore) {
    if (!key.includes(receiptId)) continue
    const record = JSON.parse(raw) as { consumedAt?: string }
    delete record.consumedAt
    kvStore.set(key, JSON.stringify(record))
  }
}

function createEntryCall(collectionId: string, title: string) {
  return {
    toolCallId: `call-${title}`,
    toolName: 'createEntry',
    args: { collectionId, data: { title } },
  }
}

function subEnvelope(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return {
    type,
    payload,
    actor: { userId: USER_ID, source: 'ai' },
    timestamp: NOW,
  }
}

function toolCallResponse(toolCalls: Array<Record<string, unknown>>) {
  return {
    text: 'Done.',
    steps: [
      {
        stepType: 'initial',
        text: '',
        toolCalls,
        toolResults: [],
        finishReason: 'tool-calls',
        usage: { promptTokens: 5, completionTokens: 5 },
        warnings: [],
      },
    ],
    finishReason: 'stop',
    usage: { promptTokens: 5, completionTokens: 5 },
    warnings: [],
  }
}

async function entryTitles() {
  const rows = await db.select({ data: entries.data }).from(entries).all()
  return rows.map((row) => String((row.data as { title?: string })?.title ?? ''))
}

async function ledgerRows() {
  return db
    .select({
      id: processedCommands.id,
      commandType: processedCommands.commandType,
      status: processedCommands.status,
    })
    .from(processedCommands)
    .all()
}

function baseOptions() {
  return {
    userId: USER_ID,
    env: {} as Env,
    db,
    kv,
    metadata: { tenantId: TENANT },
  }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kvStore = new Map()
  kv = makeKv(kvStore)
  __resetPreviewReceiptStoreForTests()
  vi.clearAllMocks()

  await db.insert(user).values({
    id: USER_ID,
    email: 'r7@example.com',
    name: 'R7',
    role: 'admin',
    emailVerified: true,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
  await db.insert(collections).values({
    id: COL,
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts-r7',
    fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
    supportedLocales: ['en'],
    defaultLocale: 'en',
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
})

afterEach(() => harness?.close())

describe('R7 AI command replay must be ledger-guarded, not receipt-guarded', () => {
  it('A: replaying a batch preview after a mid-batch failure does not create a second entry', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        createEntryCall(COL, 'Alpha'),
        createEntryCall(MISSING_COL, 'Broken tail'),
      ])
    )

    const first = await executeGeneratedCommands({ ...baseOptions(), prompt: 'two posts', dryRun: false })
    expect(first.status).toBe('failed')
    expect(await entryTitles()).toEqual(['Alpha'])

    forceReceiptUnconsumed(first.previewReceipt as string)
    const replay = await executeGeneratedCommands({
      ...baseOptions(),
      previewReceipt: first.previewReceipt,
      dryRun: false,
    })

    // The reviewed prefix replays from the ledger instead of re-running.
    expect(await entryTitles()).toEqual(['Alpha'])
    expect(replay.results?.[0]?.status).toBe('success')
    expect(replay.results?.[0]?.commandId).toBe(first.results?.[0]?.commandId)
  })

  it('B: keys are receipt-scoped and position-derived, and fit the shared bound', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        createEntryCall(COL, 'Alpha'),
        createEntryCall(COL, 'Beta'),
      ])
    )
    const run = await executeGeneratedCommands({ ...baseOptions(), prompt: 'two posts', dryRun: false })
    expect(run.status).toBe('success')
    expect(await entryTitles()).toEqual(['Alpha', 'Beta'])

    const receiptId = run.previewReceipt as string
    const rows = await ledgerRows()
    const keyed = rows.filter((row) => String(row.id).includes('idem_ai-cmd:'))
    expect(keyed.length).toBeGreaterThanOrEqual(2)
    for (const row of keyed) {
      const key = String(row.id).replace(/^.*idem_/, '')
      expect(key.startsWith(`ai-cmd:${receiptId}:`)).toBe(true)
      expect(key.length).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
    }
    // Position, not content, and not a fresh uuid: the two slots are distinct.
    expect(keyed.map((row) => row.id).sort()).toEqual([
      `idem_ai-cmd:${receiptId}:0`,
      `idem_ai-cmd:${receiptId}:1`,
    ])
  })

  it('C: replaying a transaction preview after a sub-command failure does not re-apply the prefix', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        {
          toolCallId: 'call-tx',
          toolName: 'transaction',
          args: {
            commands: [
              subEnvelope('createEntry', { collectionId: COL, data: { title: 'Tx Alpha' } }),
              subEnvelope('createEntry', {
                collectionId: MISSING_COL,
                data: { title: 'Tx Broken' },
              }),
            ],
          },
        },
      ])
    )

    const first = await executeGeneratedCommands({
      ...baseOptions(),
      prompt: 'transaction with a bad tail',
      dryRun: false,
    })
    expect(first.status).toBe('failed')
    expect(await entryTitles()).toEqual(['Tx Alpha'])

    forceReceiptUnconsumed(first.previewReceipt as string)
    await executeGeneratedCommands({
      ...baseOptions(),
      previewReceipt: first.previewReceipt,
      dryRun: false,
    })

    expect(await entryTitles()).toEqual(['Tx Alpha'])
    const rows = await ledgerRows()
    // Sub-commands inherit positions under the transaction slot
    // (`ai-cmd:<receiptId>:0:<subIndex>`), which is what makes the applied
    // prefix recognizable on the replay.
    expect(rows.some((row) => String(row.id) === `idem_ai-cmd:${first.previewReceipt}:0`)).toBe(true)
  })

  it('D: two intentionally identical commands in one reviewed plan both apply', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        createEntryCall(COL, 'Same title'),
        createEntryCall(COL, 'Same title'),
      ])
    )
    const run = await executeGeneratedCommands({ ...baseOptions(), prompt: 'two identical posts', dryRun: false })
    expect(run.status).toBe('success')
    // A content-derived key would answer the second slot from the first one's
    // ledger row and silently drop a command the reviewer approved.
    expect((await entryTitles()).filter((title) => title === 'Same title')).toHaveLength(2)
  })

  it('E: a preview applies nothing, carries no key, and reserves no ledger slot', async () => {
    mockGenerateText.mockResolvedValue(toolCallResponse([createEntryCall(COL, 'Preview only')]))

    const preview = await executeGeneratedCommands({ ...baseOptions(), prompt: 'preview me' })
    expect(preview.status).toBe('dry_run')
    expect(preview.commands.every((cmd: CommandEnvelope) => cmd.idempotencyKey === undefined)).toBe(
      true
    )
    expect(await entryTitles()).toEqual([])
    expect(await ledgerRows()).toEqual([])

    // The apply of that same reviewed plan must still be able to take its slot:
    // a preview that had written a terminal 'dry_run' row under the apply's key
    // would answer the real execution with the cached preview and mutate nothing.
    const applied = await executeGeneratedCommands({
      ...baseOptions(),
      prompt: 'preview me',
      dryRun: false,
    })
    expect(applied.status).toBe('success')
    expect(await entryTitles()).toEqual(['Preview only'])
  })

  it('F: a model-supplied sub-command key can never occupy a slot of its choosing', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        {
          toolCallId: 'call-tx',
          toolName: 'transaction',
          args: {
            commands: [
              {
                ...subEnvelope('createEntry', { collectionId: COL, data: { title: 'Owned' } }),
                idempotencyKey: 'attacker-chosen-key',
                dryRun: true,
              },
            ],
          },
        },
      ])
    )
    const run = await executeGeneratedCommands({
      ...baseOptions(),
      prompt: 'try to own the slot',
      dryRun: false,
    })
    expect(run.status).toBe('success')
    const rows = await ledgerRows()
    expect(rows.some((row) => String(row.id).includes('attacker-chosen-key'))).toBe(false)
    expect(rows.some((row) => String(row.id).includes('idem_ai-cmd:'))).toBe(true)
    // The stripped model `dryRun` must not turn the sub into a no-op the saga
    // reports as applied.
    expect(await entryTitles()).toEqual(['Owned'])
  })
})

describe('R7 key budget: the derived key cannot overflow the ledger namespace', () => {
  it('every key the engine ledger saw for an AI run stays inside the shared bound', async () => {
    mockGenerateText.mockResolvedValue(
      toolCallResponse([
        createEntryCall(COL, 'Alpha'),
        createEntryCall(COL, 'Beta'),
        createEntryCall(COL, 'Gamma'),
      ])
    )
    const run = await executeGeneratedCommands({ ...baseOptions(), prompt: 'three posts', dryRun: false })
    expect(run.status).toBe('success')
    const rows = await ledgerRows()
    const keyed = rows.filter((row) => String(row.id).includes('idem_ai-cmd:'))
    expect(keyed).toHaveLength(3)
    for (const row of keyed) {
      const key = String(row.id).replace(/^.*idem_/, '')
      // Leaves the engine room for one `${key}:${subIndex}` suffix per slot.
      expect(key.length + 8).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
    }
  })
})
