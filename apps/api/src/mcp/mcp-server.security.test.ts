import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '@/commands/engine'
import { processMcpMessage, MCP_TOOLS } from '@/mcp/mcp-server'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import {
  createPreviewReceipt,
  __resetPreviewReceiptStoreForTests,
} from '@/ai/preview-receipt.service'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

vi.mock('@/collections/collections.repository', () => {
  const findAll = vi.fn()
  return {
    collectionsRepository: {
      findAll,
      findAllWithTruncation: vi.fn(async (...args: unknown[]) => ({
        rows: await (findAll as (...a: unknown[]) => Promise<unknown[]>)(...args),
        truncated: false,
      })),
      findBySlug: vi.fn(),
      findById: vi.fn(),
    },
  }
})

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
  },
}))

describe('MCP server RBAC + tenant scope hardening', () => {
  const mockDb = {} as Database
  const mockKv = {} as KVNamespace

  const baseCtx: CommandContext = {
    db: mockDb,
    kv: mockKv,
    actor: { userId: 'agent-1', source: 'ai' },
    tenantScope: 'tenant-a',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
  })

  describe('role gate on mutation tools', () => {
    it('denies edgecms_execute_command for viewers without calling the engine', async () => {
      const viewerCtx: CommandContext = { ...baseCtx, actorRole: 'viewer' }
      const response = await processMcpMessage(viewerCtx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'edgecms_execute_command',
          arguments: { previewReceipt: 'rcpt_any' },
        },
      })

      const result = response.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toContain('editor or admin')
      expect(mockExecuteCommand).not.toHaveBeenCalled()
    })

    it('denies edgecms_preview_command for viewers', async () => {
      const viewerCtx: CommandContext = { ...baseCtx, actorRole: 'viewer' }
      const response = await processMcpMessage(viewerCtx, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'edgecms_preview_command',
          arguments: { type: 'createEntry', payload: { data: { title: 'x' } } },
        },
      })

      const result = response.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(result.isError).toBe(true)
      expect(mockExecuteCommand).not.toHaveBeenCalled()
    })

    it('hides mutation tools from tools/list for viewers but keeps read-only tools', async () => {
      const viewerCtx: CommandContext = { ...baseCtx, actorRole: 'viewer' }
      const response = await processMcpMessage(viewerCtx, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
      })
      const tools = (response.result as { tools: typeof MCP_TOOLS }).tools
      const names = tools.map((t) => t.name)
      expect(names).not.toContain('edgecms_execute_command')
      expect(names).not.toContain('edgecms_preview_command')
      expect(names).toContain('edgecms_list_collections')
      expect(names).toContain('edgecms_get_entry')
      expect(names).toContain('edgecms_search_rag')
    })

    it('allows editors to execute a verified receipt', async () => {
      const editorCtx: CommandContext = { ...baseCtx, actorRole: 'editor' }
      const receipt = await createPreviewReceipt({
        commands: [
          {
            type: 'createEntry',
            payload: { collectionId: 'posts', data: { title: 'T' } },
            actor: { userId: 'agent-1', source: 'ai' },
            timestamp: new Date().toISOString(),
          },
        ],
        userId: 'agent-1',
        tenantId: 'tenant-a',
        kv: mockKv,
      })
      mockExecuteCommand.mockResolvedValueOnce({
        commandId: 'cmd-1',
        type: 'createEntry',
        status: 'success',
        executedAt: new Date().toISOString(),
      })

      const response = await processMcpMessage(editorCtx, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'edgecms_execute_command',
          arguments: { previewReceipt: receipt.receiptId },
        },
      })
      const result = response.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(result.isError).toBeFalsy()
      expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    })
  })

  describe('tenant scope is derived only from ctx.tenantScope', () => {
    it('no tool schema advertises a tenantId argument', () => {
      for (const tool of MCP_TOOLS) {
        expect(Object.keys(tool.inputSchema.properties)).not.toContain('tenantId')
      }
    })

    it('ignores a caller-supplied args.tenantId on list_collections', async () => {
      ;(collectionsRepository.findAll as any).mockResolvedValueOnce([])
      await processMcpMessage(baseCtx, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'edgecms_list_collections',
          arguments: { tenantId: 'tenant-evil' },
        },
      })
      expect(collectionsRepository.findAllWithTruncation).toHaveBeenCalledWith(mockDb, 'tenant-a')
    })

    it('ignores a caller-supplied args.tenantId on get_entry', async () => {
      ;(entriesRepository.findById as any).mockResolvedValueOnce(null)
      await processMcpMessage(baseCtx, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'edgecms_get_entry',
          arguments: { entryId: 'e1', tenantId: 'tenant-evil' },
        },
      })
      expect(entriesRepository.findById).toHaveBeenCalledWith(mockDb, 'e1', 'tenant-a')
    })

    it('ignores a caller-supplied args.tenantId on list_entries', async () => {
      ;(collectionsRepository.findBySlug as any).mockResolvedValueOnce({ id: 'col-1', slug: 'posts' })
      ;(entriesRepository.findAll as any).mockResolvedValueOnce({ rows: [], total: 0 })
      await processMcpMessage(baseCtx, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'edgecms_list_entries',
          arguments: { collectionSlug: 'posts', tenantId: 'tenant-evil' },
        },
      })
      expect(collectionsRepository.findBySlug).toHaveBeenCalledWith(mockDb, 'posts', 'tenant-a')
      expect(entriesRepository.findAll).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ tenantId: 'tenant-a', collectionId: 'col-1' })
      )
    })
  })
})