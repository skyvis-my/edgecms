/**
 * Viewer-role MCP reads must return only publicly visible rows.
 *
 * Mutation tools were role-gated, but read tools passed caller status
 * through and returned any-status rows, so an authenticated global
 * viewer (no read ability on REST admin) could read draft content via
 * edgecms_list_entries / edgecms_get_entry on the global mount.
 * Viewer-equivalent callers (cannot mutate, including via tenant
 * membership) get the public visibility predicate instead.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { CommandContext } from '@/commands/engine'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'

vi.mock('@/commands/engine', () => ({
  executeCommand: vi.fn(),
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findBySlug: vi.fn(),
    findById: vi.fn(),
    findAll: vi.fn(),
    findAllWithTruncation: vi.fn(),
  },
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findVisibleByCollection: vi.fn(),
  },
}))

const { handleMcpToolCall } = await import('@/mcp/mcp-server')

const draftEntry = {
  id: 'e-draft',
  status: 'draft',
  publishAt: null,
  unpublishAt: null,
  data: { title: 'Secret draft' },
}
const publishedEntry = {
  id: 'e-pub',
  status: 'published',
  publishAt: null,
  unpublishAt: null,
  data: { title: 'Public post' },
}

function ctxWith(actorRole: string): CommandContext {
  return {
    db: {} as CommandContext['db'],
    actor: { userId: 'user-1', source: 'ai' },
    actorRole,
    tenantScope: 'tenant-a',
  } as CommandContext
}

function textOf(result: { content?: Array<{ text?: string }> }): string {
  return result.content?.[0]?.text ?? ''
}

describe('MCP viewer reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(collectionsRepository.findBySlug as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'col-1',
      slug: 'posts',
    })
    ;(entriesRepository.findVisibleByCollection as ReturnType<typeof vi.fn>).mockResolvedValue({
      rows: [publishedEntry],
      total: 1,
    })
    ;(entriesRepository.findAll as ReturnType<typeof vi.fn>).mockResolvedValue({
      rows: [draftEntry, publishedEntry],
      total: 2,
    })
    ;(entriesRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue(draftEntry)
  })

  it('viewer list ignores caller draft status and serves visible rows only', async () => {
    const result = await handleMcpToolCall(ctxWith('viewer'), 'edgecms_list_entries', {
      collectionSlug: 'posts',
      status: 'draft',
    })
    expect(textOf(result)).toContain('e-pub')
    expect(textOf(result)).not.toContain('Secret draft')
    expect(entriesRepository.findAll).not.toHaveBeenCalled()
    expect(entriesRepository.findVisibleByCollection).toHaveBeenCalled()
  })

  it('viewer get_entry refuses draft rows', async () => {
    const result = await handleMcpToolCall(ctxWith('viewer'), 'edgecms_get_entry', {
      entryId: 'e-draft',
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain('Secret draft')
  })

  it('editor get_entry still reads drafts', async () => {
    const result = await handleMcpToolCall(ctxWith('editor'), 'edgecms_get_entry', {
      entryId: 'e-draft',
    })
    expect(result.isError).not.toBe(true)
    expect(textOf(result)).toContain('Secret draft')
  })
})
