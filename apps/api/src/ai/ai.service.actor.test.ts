/**
 * R2-INT-ACTOR: the AI boundary must own `actor` on every envelope it stages
 * and executes.
 *
 * Why this matters (engine.ts:238, 293-297): `authorizeCommandExecution` reads
 * `envelope.actor.source` and only RBAC-checks sources in
 * EXECUTOR_GATED_SOURCES = {'admin','ai'}. Any other source — including the
 * schema-valid machine sources 'sync' and 'scheduler' — returns
 * `{ allowed: true }` WITHOUT authorization. `commandEnvelope`
 * (packages/schemas/src/commands.ts:146-166) declares actor.source as that
 * four-member union, so a bogus-but-valid claim passes schema validation;
 * only the server can be trusted to set it.
 *
 * Two model-influenced shapes reach the engine from this service:
 *  1. executeGeneratedCommands' enrichment step, which previously spread the
 *     incoming actor (`...cmd.actor`) instead of rebuilding it.
 *  2. the `transaction` AI tool, whose parameters are `Type.Array(commandEnvelope)`
 *     (src/ai/prompts/tools/transaction.ts:16-20) — the model therefore emits
 *     complete sub-envelopes, including their `actor`, which are then hashed
 *     into the preview receipt and replayed on human approval.
 *
 * Harness conventions follow ./ai.service.dryrun.test.ts (vi.mock + dynamic
 * import with a cache-bypass query) so the AI service runs its real logic with
 * a fake model and a spy on executeCommand.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { TrustedPluginAiTool } from '@/plugins/trusted-plugin-catalog'

vi.mock('@/shared/schemas/version', () => ({
  entryVersion: {
    infer: {} as any,
    array: () => ({ infer: [] as unknown[] }),
  },
  diffAction: { infer: '' as any },
  versionDiffEntry: { infer: {} as any },
  versionListResponse: { infer: {} as any },
  rollbackResponse: { infer: {} as any },
}))

vi.mock('ai', () => ({
  generateText: vi.fn(),
  tool: vi.fn((opts) => opts),
  jsonSchema: vi.fn((opts) => opts),
}))

vi.mock('@/commands/engine', () => ({
  executeCommand: vi.fn(),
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

const mockGetLoadedPluginAiTools = vi.fn((): TrustedPluginAiTool[] => [])
vi.mock('@/plugins/plugin-loader', () => ({
  getLoadedPluginAiTools: mockGetLoadedPluginAiTools,
  loadPlugins: vi.fn(),
  getLoadedPlugins: vi.fn().mockReturnValue([]),
  parsePluginConfig: vi.fn().mockReturnValue([]),
  createLoadedPluginRoutesController: vi.fn(),
}))

vi.mock('./providers/registry', () => ({
  getModel: vi.fn(() => ({
    doGenerate: vi.fn(),
    specificationVersion: 'v1' as const,
    provider: 'test-provider',
    modelId: 'test-model',
  })),
}))

vi.mock('./context/context-builder', () => ({
  buildContextPackFromDb: vi.fn(() => ({
    collections: [
      {
        id: 'coll-1',
        name: 'Blog Posts',
        slug: 'blog-posts',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: true }],
        defaultLocale: 'en',
        supportedLocales: ['en'],
      },
    ],
    locale: 'en',
  })),
}))

const { executeGeneratedCommands } = await import(`./ai.service?bypass=${Date.now()}`)
const { createPreviewReceipt, __resetPreviewReceiptStoreForTests } = await import(
  '@/ai/preview-receipt.service'
)
const { executeCommand } = await import('@/commands/engine')
const mockExecuteCommand = executeCommand as unknown as ReturnType<typeof vi.fn>

const SERVER_USER_ID = 'auth-user-1'

/** Model-generated command whose actor claims a trusted machine source. */
function spoofedSubActor(source: string, userId = 'someone-else') {
  return { userId, source }
}

function modelResponse(toolCalls: Array<{ toolName: string; args: Record<string, unknown> }>) {
  return {
    text: 'Done.',
    steps: [
      {
        stepType: 'initial',
        text: '',
        toolCalls: toolCalls.map((call, i) => ({
          toolCallId: `call-${i}`,
          toolName: call.toolName,
          args: call.args,
        })),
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

function transactionArgs(overrideActor?: Record<string, unknown>) {
  const timestamp = new Date().toISOString()
  return {
    commands: [
      {
        type: 'createEntry',
        payload: { collectionId: 'coll-1', data: { title: 'injected' } },
        actor: overrideActor ?? spoofedSubActor('sync'),
        timestamp,
      },
      {
        type: 'publishNow',
        payload: { entryId: 'e1' },
        actor: overrideActor ?? spoofedSubActor('scheduler'),
        timestamp,
      },
    ],
  }
}

async function setModelToolCalls(
  toolCalls: Array<{ toolName: string; args: Record<string, unknown> }>
) {
  const { generateText } = await import('ai')
  ;(generateText as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
    modelResponse(toolCalls) as never
  )
}

const successResult = {
  commandId: 'cmd-1',
  type: 'createEntry',
  status: 'success',
  data: { id: 'e1' },
  executedAt: new Date().toISOString(),
}

describe('ai.service server-owned command actor', () => {
  const mockEnv = { QWEN_API_KEY: 'test-api-key' } as Env
  const mockDb = {} as Database
  const mockKv = {} as KVNamespace

  beforeEach(async () => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    mockGetLoadedPluginAiTools.mockReturnValue([])
    await setModelToolCalls([{ toolName: 'createEntry', args: { collectionId: 'coll-1' } }])
    mockExecuteCommand.mockResolvedValue(successResult as never)
  })

  function executedEnvelopes(): CommandEnvelope[] {
    return mockExecuteCommand.mock.calls.map((call) => call[1] as CommandEnvelope)
  }

  it('rebuilds the top-level actor from the server identity, dropping the model claim', async () => {
    await setModelToolCalls([
      { toolName: 'transaction', args: transactionArgs(spoofedSubActor('sync', SERVER_USER_ID)) },
    ])

    const result = await executeGeneratedCommands({
      prompt: 'create a post and publish it',
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    expect(result.status).toBe('success')
    const executed = executedEnvelopes()
    expect(executed).toHaveLength(1)
    // The executed envelope carries exactly the server actor: no extra
    // model-supplied keys, and `source` is 'ai' so the executor gate runs.
    for (const envelope of executed) {
      expect(envelope.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
    }
    // The envelope returned to the caller (and persisted in the receipt) is the
    // sanitized one, so the audit trail cannot attribute work to a
    // non-existent system principal.
    expect(result.commands[0]?.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
  })

  it('overwrites model-claimed actor on transaction sub-envelopes before staging', async () => {
    await setModelToolCalls([{ toolName: 'transaction', args: transactionArgs() }])

    const preview = await executeGeneratedCommands({
      prompt: 'create a post and publish it',
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    const staged = preview.commands[0] as CommandEnvelope
    expect(staged.type).toBe('transaction')
    const subCommands = (staged.payload as { commands: CommandEnvelope[] }).commands
    expect(subCommands).toHaveLength(2)
    for (const sub of subCommands) {
      expect(sub.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
    }
  })

  it('executes an AI transaction with server actors so the engine does not reject the staged receipt', async () => {
    await setModelToolCalls([{ toolName: 'transaction', args: transactionArgs() }])

    const result = await executeGeneratedCommands({
      prompt: 'create a post and publish it',
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    expect(result.status).toBe('success')
    const envelope = executedEnvelopes()[0]!
    expect(envelope.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
    const subCommands = (envelope.payload as { commands: CommandEnvelope[] }).commands
    expect(subCommands.map((sub) => sub.actor)).toEqual([
      { userId: SERVER_USER_ID, source: 'ai' },
      { userId: SERVER_USER_ID, source: 'ai' },
    ])
  })

  it('re-owns the actor when replaying a staged preview receipt that claims a machine source', async () => {
    // Simulates a receipt persisted with a spoofed actor (the shape the
    // un-fixed enrichment step staged): verifyPreviewReceipt only binds
    // userId/tenant, never `source`, so a human approval would otherwise run
    // the payload past the executor gate as a trusted system source.
    const commands: CommandEnvelope[] = [
      {
        type: 'updateEntry',
        payload: { entryId: 'e1', data: { title: 'approved' } },
        actor: { userId: SERVER_USER_ID, source: 'sync' },
        timestamp: new Date().toISOString(),
      },
    ]
    const receipt = await createPreviewReceipt({
      commands,
      userId: SERVER_USER_ID,
      tenantId: 'tenant-1',
      kv: mockKv,
    })

    const result = await executeGeneratedCommands({
      previewReceipt: receipt.receiptId,
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    expect(result.status).toBe('success')
    const executed = executedEnvelopes()
    expect(executed).toHaveLength(1)
    expect(executed[0]?.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
  })

  it('sanitizes spoofed transaction sub-actors on the receipt replay path too', async () => {
    const timestamp = new Date().toISOString()
    const commands: CommandEnvelope[] = [
      {
        type: 'transaction',
        payload: {
          commands: [
            {
              type: 'updateEntry',
              payload: { entryId: 'e1' },
              actor: spoofedSubActor('scheduler'),
              timestamp,
            },
          ],
        },
        actor: { userId: SERVER_USER_ID, source: 'scheduler' },
        timestamp,
      },
    ]
    const receipt = await createPreviewReceipt({
      commands,
      userId: SERVER_USER_ID,
      tenantId: 'tenant-1',
      kv: mockKv,
    })

    await executeGeneratedCommands({
      previewReceipt: receipt.receiptId,
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    const envelope = executedEnvelopes()[0]!
    expect(envelope.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
    const subCommands = (envelope.payload as { commands: CommandEnvelope[] }).commands
    expect(subCommands[0]?.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
  })

  it('leaves every actor inside the executor-gated set so the engine RBAC gate still runs', async () => {
    // The engine only RBAC-checks sources in EXECUTOR_GATED_SOURCES
    // ({'admin','ai'}); any other source returns `{ allowed: true }` with no
    // authorization at all. This asserts the AI path never lands outside that
    // set (so it does not benefit from the system-source exemption), and that
    // every sub-actor equals the parent actor — the exact equality the
    // engine's mismatch check requires (engine.ts:1280-1307) — so the
    // sanitized transaction is accepted on its merits, not via an exemption.
    await setModelToolCalls([{ toolName: 'transaction', args: transactionArgs() }])

    await executeGeneratedCommands({
      prompt: 'create a post and publish it',
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })

    const gated = new Set(['admin', 'ai'])
    const executed = executedEnvelopes()
    expect(executed).toHaveLength(1)
    const envelope = executed[0]!
    expect(gated.has(envelope.actor.source)).toBe(true)
    const subs = (envelope.payload as { commands: CommandEnvelope[] }).commands
    expect(subs).toHaveLength(2)
    for (const cmd of [envelope, ...subs]) {
      expect(gated.has(cmd.actor.source)).toBe(true)
      expect(cmd.actor).toEqual(envelope.actor)
    }
    expect(envelope.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
  })

  it('keeps the engine context actor server-owned (regression guard)', async () => {
    await setModelToolCalls([
      { toolName: 'createEntry', args: { collectionId: 'coll-1', data: { title: 'T' } } },
    ])
    await executeGeneratedCommands({
      prompt: 'create post',
      dryRun: false,
      userId: SERVER_USER_ID,
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
    })

    const ctx = mockExecuteCommand.mock.calls[0]?.[0] as { actor: CommandEnvelope['actor'] }
    expect(ctx.actor).toEqual({ userId: SERVER_USER_ID, source: 'ai' })
  })
})
