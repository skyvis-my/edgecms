import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '@/commands/engine'
import { processMcpMessage } from '@/mcp/mcp-server'
import { __resetPreviewReceiptStoreForTests } from '@/ai/preview-receipt.service'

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

type ToolResult = { isError?: boolean; content: Array<{ text: string }> }

async function callTool(ctx: CommandContext, name: string, args: Record<string, unknown>) {
  const response = await processMcpMessage(ctx, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  return response.result as ToolResult
}

describe('MCP tool argument validation at the boundary', () => {
  const ctx: CommandContext = {
    db: {} as Database,
    kv: {} as KVNamespace,
    actor: { userId: 'agent-1', source: 'ai' },
    actorRole: 'admin',
    tenantScope: 'tenant-a',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    mockExecuteCommand.mockResolvedValue({ status: 'dry_run', diff: [] })
  })

  it('rejects type=transaction before reaching the engine', async () => {
    const result = await callTool(ctx, 'edgecms_preview_command', {
      type: 'transaction',
      payload: { commands: [] },
    })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('Invalid arguments')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('rejects unknown command types', async () => {
    const result = await callTool(ctx, 'edgecms_preview_command', {
      type: 'dropTable',
      payload: {},
    })
    expect(result.isError).toBe(true)
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('rejects a missing or non-object payload', async () => {
    const missing = await callTool(ctx, 'edgecms_preview_command', { type: 'createEntry' })
    expect(missing.isError).toBe(true)
    const nonObject = await callTool(ctx, 'edgecms_preview_command', {
      type: 'createEntry',
      payload: 'not-an-object',
    })
    expect(nonObject.isError).toBe(true)
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('rejects a non-integer optimisticVersion', async () => {
    const result = await callTool(ctx, 'edgecms_preview_command', {
      type: 'updateEntry',
      payload: { entryId: 'e1' },
      optimisticVersion: 1.5,
    })
    expect(result.isError).toBe(true)
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('accepts a valid preview and forwards the validated envelope', async () => {
    const result = await callTool(ctx, 'edgecms_preview_command', {
      type: 'createEntry',
      payload: { collectionId: 'posts', data: { title: 'Valid' } },
    })
    expect(result.isError).toBeFalsy()
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    const [, envelope] = mockExecuteCommand.mock.calls[0]!
    expect(envelope.type).toBe('createEntry')
    expect(envelope.dryRun).toBe(true)
    expect(result.content[0]?.text).toContain('previewReceipt')
  })

  it('rejects a non-object command verification envelope on execute', async () => {
    const result = await callTool(ctx, 'edgecms_execute_command', {
      previewReceipt: 'rcpt_any',
      command: 'not-an-object',
    })
    expect(result.isError).toBe(true)
    expect(mockExecuteCommand).not.toHaveBeenCalled()
  })

  it('rejects missing required string args on read tools', async () => {
    const noEntry = await callTool(ctx, 'edgecms_get_entry', {})
    expect(noEntry.isError).toBe(true)
    const noSlug = await callTool(ctx, 'edgecms_get_schema', { collectionSlug: 42 })
    expect(noSlug.isError).toBe(true)
    const noListSlug = await callTool(ctx, 'edgecms_list_entries', {})
    expect(noListSlug.isError).toBe(true)
  })
})