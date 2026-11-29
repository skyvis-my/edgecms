import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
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

import { __resetPreviewReceiptStoreForTests } from '@/ai/preview-receipt.service'

const { executeGeneratedCommands } = await import(`./ai.service?bypass=${Date.now()}`)
const { executeCommand } = await import('@/commands/engine')
const mockExecuteCommand = executeCommand as unknown as ReturnType<typeof vi.fn>

function toolCallResponse(toolNames: string[]) {
  return {
    text: 'Done.',
    steps: [
      {
        stepType: 'initial',
        text: '',
        toolCalls: toolNames.map((toolName, i) => ({
          toolCallId: `call-${i}`,
          toolName,
          args: { collectionId: 'coll-1', data: { title: `T${i}` } },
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

describe('AI command dryRun fail-safe default', () => {
  const mockEnv = { QWEN_API_KEY: 'test-api-key' } as Env
  const mockDb = {} as Database
  const mockKv = {} as KVNamespace

  beforeEach(async () => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    mockGetLoadedPluginAiTools.mockReturnValue([])
    const { generateText } = await import('ai')
    ;(generateText as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      toolCallResponse(['createEntry'])
    )
    mockExecuteCommand.mockResolvedValue({
      commandId: 'cmd-1',
      type: 'createEntry',
      status: 'success',
      data: { id: 'e1' },
      executedAt: new Date().toISOString(),
    })
  })

  it('previews (does not execute) when dryRun is omitted', async () => {
    const result = await executeGeneratedCommands({
      prompt: 'create post',
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    expect(result.status).toBe('dry_run')
    expect(result.previewReceipt).toStartWith('rcpt_')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('previews when dryRun is explicitly true', async () => {
    const result = await executeGeneratedCommands({
      prompt: 'create post',
      dryRun: true,
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
    })
    expect(result.status).toBe('dry_run')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('executes on explicit dryRun:false with the minted receipt attached', async () => {
    const result = await executeGeneratedCommands({
      prompt: 'create post',
      dryRun: false,
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    expect(result.status).toBe('success')
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    const envelope = mockExecuteCommand.mock.calls[0]?.[1]
    expect(envelope.previewReceipt).toStartWith('rcpt_')
  })

  it('correlates multi-command explicit execution via transactionId without premature consumption', async () => {
    const { generateText } = await import('ai')
    ;(generateText as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      toolCallResponse(['createEntry', 'createEntry'])
    )
    const result = await executeGeneratedCommands({
      prompt: 'create two posts',
      dryRun: false,
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
    })
    expect(result.status).toBe('success')
    expect(mockExecuteCommand).toHaveBeenCalledTimes(2)
    for (const call of mockExecuteCommand.mock.calls) {
      expect(call[1].previewReceipt).toBeUndefined()
      expect(call[1].transactionId).toStartWith('rcpt_')
    }
  })

  it('previews a submitted receipt unless dryRun:false is explicit', async () => {
    const preview = await executeGeneratedCommands({
      prompt: 'create post',
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    mockExecuteCommand.mockClear()

    const result = await executeGeneratedCommands({
      previewReceipt: preview.previewReceipt,
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    expect(result.status).toBe('dry_run')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('executes a verified receipt on explicit dryRun:false', async () => {
    const preview = await executeGeneratedCommands({
      prompt: 'create post',
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    mockExecuteCommand.mockClear()

    const result = await executeGeneratedCommands({
      previewReceipt: preview.previewReceipt,
      dryRun: false,
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
      metadata: { tenantId: 'tenant-1' },
    })
    expect(result.status).toBe('success')
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(mockExecuteCommand.mock.calls[0]?.[1].previewReceipt).toBe(preview.previewReceipt)
  })

  it('rejects an invalid receipt even with dryRun:false', async () => {
    expect(
      executeGeneratedCommands({
        previewReceipt: 'rcpt_does_not_exist',
        dryRun: false,
        userId: 'u1',
        env: mockEnv,
        db: mockDb,
        kv: mockKv,
      })
    ).rejects.toThrow('Preview receipt verification failed')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('bounds generateText with an output-token cap and abort signal', async () => {
    await executeGeneratedCommands({
      prompt: 'create post',
      userId: 'u1',
      env: mockEnv,
      db: mockDb,
      kv: mockKv,
    })
    const { generateText } = await import('ai')
    const options = (generateText as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
    expect(options.maxOutputTokens).toBeGreaterThan(0)
    expect(options.maxOutputTokens).toBeLessThanOrEqual(8192)
    expect(options.abortSignal).toBeInstanceOf(AbortSignal)
  })
})