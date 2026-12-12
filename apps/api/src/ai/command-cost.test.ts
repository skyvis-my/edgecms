import { beforeEach, expect, it, mock } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'

const generateText = mock(async (_args: { system: string; tools: Record<string, unknown>; maxOutputTokens: number }) =>
  ({ text: 'ok', steps: [], usage: {} }))
const getModel = mock((tier: string) => ({ tier }))
const posts = { id: 'p', name: 'Posts', slug: 'posts', fields: [], supportedLocales: ['en'] }
const authors = { ...posts, id: 'a', name: 'Authors', slug: 'authors' }
const findAll = mock(async () => [posts, authors])
const findBySlug = mock(async (_db: Database, slug: string, _tenantId: string) =>
  slug === 'posts' ? posts : undefined)
const findById = mock(async () => undefined)
mock.module('ai', () => ({ generateText, jsonSchema: (s: unknown) => s, tool: (s: unknown) => s }))
mock.module('@/commands/engine', () => ({ executeCommand: mock() }))
mock.module('./providers/registry', () => ({ getModel }))
mock.module('@/collections/collections.repository', () => ({ collectionsRepository: { findAll, findBySlug } }))
mock.module('@/entries/entries.repository', () => ({ entriesRepository: { findById } }))
mock.module('@/plugins/plugin-loader', () => ({
  getLoadedPluginAiTools: () => [{ name: 'customTool', description: 'test', parameters: {} }],
}))
const { generateCommands } = await import('./ai.service')
const base = {
  db: {} as Database,
  env: {} as Env,
  metadata: { tenantId: 'tenant-a' },
  context: { collectionSlug: 'posts', entryId: 'p1' },
  prompt: 'update the title',
}
beforeEach(() => { mock.clearAllMocks() })

it('sends one scoped schema and simple tools without loading unused entry data', async () => {
  await generateCommands(base)
  expect(findBySlug).toHaveBeenCalledWith(base.db, 'posts', 'tenant-a')
  expect(findAll).not.toHaveBeenCalled()
  expect(findById).not.toHaveBeenCalled()
  const request = generateText.mock.calls[0]![0]
  expect(request.system).toContain('Posts')
  expect(request.system).not.toContain('Authors')
  expect(request.tools.updateEntry).toBeDefined()
  expect(request.tools.customTool).toBeDefined()
  expect(request.tools.transaction).toBeUndefined()
  expect(request.maxOutputTokens).toBe(1024)
})

it('does not expand an unknown slug to the entire tenant or call a provider', async () => {
  await expect(generateCommands({ ...base, context: { collectionSlug: 'unknown' } })).rejects.toThrow(/collection/i)
  expect(generateText).not.toHaveBeenCalled()
  expect(findAll).not.toHaveBeenCalled()
})

it('retains schemas and tools for open chat and complex operations, with heavy routing opt-in', async () => {
  await generateCommands({ ...base, context: undefined })
  await generateCommands({ ...base, prompt: 'transaction across collections' })
  await generateCommands({ ...base, prompt: 'transaction across collections', env: { ...base.env, AI_ALLOW_HEAVY: '1' } })
  for (const [request] of generateText.mock.calls) {
    expect(request.system).toContain('Authors')
    expect(request.tools.transaction).toBeDefined()
  }
  expect(getModel.mock.calls.map(([tier]) => tier)).toEqual(['nano', 'mid', 'heavy'])
  expect(generateText.mock.calls.map(([r]) => r.maxOutputTokens)).toEqual([1024, 2048, 4096])
})
