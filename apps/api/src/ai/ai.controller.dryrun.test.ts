import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockExecuteGeneratedCommands = vi.fn()
const mockRunAiWorkflow = vi.fn()

const mockWorkerEnv = {
  DB: mockDb,
  CACHE: mockKv,
  MEDIA: {} as R2Bucket,
  ENABLE_AI_IMPORT_REVIEW: 'false',
}

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'u1' } }
      },
    },
  }),
}))

vi.mock('./ai.service', () => ({
  executeGeneratedCommands: mockExecuteGeneratedCommands,
  runAiWorkflow: mockRunAiWorkflow,
}))

vi.mock('./imports.service', () => ({
  aiImportService: {
    createBatch: vi.fn(),
    addSource: vi.fn(),
    analyze: vi.fn(),
    getBatchDetail: vi.fn(),
    updateSuggestion: vi.fn(),
    dryRunSuggestionSet: vi.fn(),
    applySuggestionSet: vi.fn(),
  },
}))

const { aiController } = await import(`./ai.controller?bypass=${Date.now()}`)

describe('AI controller dryRun fail-safe default', () => {
  const app = new Elysia().use(aiController)

  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteGeneratedCommands.mockResolvedValue({
      commands: [],
      explanation: 'preview',
      status: 'dry_run',
      previewReceipt: 'rcpt_x',
    })
  })

  function post(body: Record<string, unknown>) {
    return app.handle(
      new Request('http://localhost/api/admin/ai/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  }

  it('defaults dryRun to true when the client omits it', async () => {
    const response = await post({ prompt: 'create post' })
    expect(response.status).toBe(200)
    expect(mockExecuteGeneratedCommands).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true })
    )
  })

  it('passes an explicit dryRun:false through unchanged', async () => {
    mockExecuteGeneratedCommands.mockResolvedValue({
      commands: [],
      explanation: 'executed',
      status: 'success',
      results: [],
      previewReceipt: 'rcpt_x',
    })
    const response = await post({ prompt: 'create post', dryRun: false })
    expect(response.status).toBe(200)
    expect(mockExecuteGeneratedCommands).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false })
    )
  })

  it('defaults dryRun to true for receipt submissions without the flag', async () => {
    const response = await post({ previewReceipt: 'rcpt_x' })
    expect(response.status).toBe(200)
    expect(mockExecuteGeneratedCommands).toHaveBeenCalledWith(
      expect.objectContaining({ previewReceipt: 'rcpt_x', dryRun: true })
    )
  })
})