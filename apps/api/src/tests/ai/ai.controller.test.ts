import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

type AiCommandResponseBody = {
  success: boolean
  data?: {
    commands?: Array<{ actor: { userId: string } }>
    steps?: Array<{ status: string }>
    batch?: unknown
    source?: unknown
    suggestion?: unknown
  }
  error?: { code: string; message?: string }
  err?: { code: string; msg?: string }
}

type SentResponse = { status: number; body: AiCommandResponseBody }

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockExecuteGeneratedCommands = vi.fn()
const mockRunAiWorkflow = vi.fn()
const mockAiImportService = {
  createBatch: vi.fn(),
  addSource: vi.fn(),
  analyze: vi.fn(),
  getBatchDetail: vi.fn(),
  updateSuggestion: vi.fn(),
  dryRunSuggestionSet: vi.fn(),
  applySuggestionSet: vi.fn(),
}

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

vi.mock('../../ai/ai.service', () => ({
  executeGeneratedCommands: mockExecuteGeneratedCommands,
  runAiWorkflow: mockRunAiWorkflow,
}))

vi.mock('../../ai/imports.service', () => ({
  aiImportService: mockAiImportService,
}))

const { aiController } = await import(`../../ai/ai.controller?bypass=${Date.now()}`)

describe('aiController', () => {
  const app = new Elysia().use(aiController)

  function send(path: string, payload?: Record<string, unknown>, method = 'POST'): Promise<SentResponse> {
    const hasBody = payload !== undefined
    const serialized = hasBody ? JSON.stringify(payload) : undefined
    return app
      .handle(
        new Request(`http://localhost/api/admin/ai/${path}`, {
          method,
          ...(hasBody
            ? {
                headers: {
                  'content-type': 'application/json',
                  // The import-source gate fails closed (411) without a declared length.
                  'content-length': String(new TextEncoder().encode(serialized).byteLength),
                },
                body: serialized,
              }
            : {}),
        })
      )
      .then(async (response) => ({
        status: response.status,
        body: (await response.json()) as AiCommandResponseBody,
      }))
  }

  function expectFailure(sent: SentResponse, status: number, code: string, field: 'error' | 'err' = 'error') {
    expect(sent.status).toBe(status)
    expect(sent.body.success).toBe(false)
    expect(sent.body[field]?.code).toBe(code)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteGeneratedCommands.mockReset()
    mockRunAiWorkflow.mockReset()
    mockWorkerEnv.ENABLE_AI_IMPORT_REVIEW = 'false'
    Object.values(mockAiImportService).forEach((fn) => fn.mockReset())
  })

  describe('POST /command', () => {
    it('returns generated commands in dryRun mode', async () => {
      mockExecuteGeneratedCommands.mockResolvedValue({
        commands: [
          {
            type: 'createEntry',
            payload: {},
            actor: { userId: 'ignored', source: 'ai' },
            timestamp: new Date().toISOString(),
          },
        ],
        explanation: 'Will create',
        status: 'dry_run',
      })

      const { status, body } = await send('command', { prompt: 'create post', dryRun: true })

      expect(status).toBe(200)
      expect(body.success).toBe(true)
      expect(body.data?.commands?.[0]?.actor.userId).toBe('ignored')
      expect(mockExecuteGeneratedCommands).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'u1',
        })
      )
    })

    it('rejects request when neither prompt nor previewReceipt is provided', async () => {
      expectFailure(await send('command', { dryRun: true }), 400, 'INVALID_INPUT')
    })

    it('executes previewReceipt successfully', async () => {
      mockExecuteGeneratedCommands.mockResolvedValue({
        commands: [],
        explanation: 'Executed preview',
        status: 'executed',
        results: [
          {
            commandId: 'c1',
            type: 'createEntry',
            status: 'success',
            executedAt: new Date().toISOString(),
          },
        ],
      })

      const { status, body } = await send('command', { previewReceipt: 'receipt-123' })

      expect(status).toBe(200)
      expect(body.success).toBe(true)
    })

    it('returns PREVIEW_RECEIPT_REQUIRED when executing without previewReceipt', async () => {
      expectFailure(await send('command', { prompt: 'do work' }), 400, 'PREVIEW_RECEIPT_REQUIRED')
    })

    it('executes commands and stops on first failed result', async () => {
      mockExecuteGeneratedCommands.mockResolvedValue({
        commands: [
          {
            type: 'createEntry',
            payload: {},
            actor: { userId: 'x', source: 'ai' },
            timestamp: new Date().toISOString(),
          },
        ],
        explanation: 'Run two',
        status: 'failed',
        results: [
          {
            commandId: 'cmd-1',
            type: 'createEntry',
            status: 'failed',
            executedAt: new Date().toISOString(),
            error: { code: 'INTERNAL_ERROR', message: 'nope' },
          },
        ],
      })

      expectFailure(
        await send('command', { prompt: 'do work', previewReceipt: 'receipt-failed' }),
        500,
        'EXECUTION_FAILED'
      )
    })

    it('maps generation exceptions to AI_GENERATION_FAILED (400)', async () => {
      mockExecuteGeneratedCommands.mockRejectedValueOnce(new Error('provider unavailable'))

      const { status, body } = await send('command', { prompt: 'fail', dryRun: true })

      expect(status).toBe(400)
      expect(body.error?.code).toBe('AI_GENERATION_FAILED')
    })
  })

  describe('POST /workflow', () => {
    it('runs named workflow and returns steps', async () => {
      mockRunAiWorkflow.mockResolvedValue({
        workflow: 'bulk_update',
        explanation: 'Prepared workflow.',
        commands: [],
        steps: [{ id: 's1', status: 'completed' }],
      })

      const { status, body } = await send('workflow', {
        workflow: 'bulk_update',
        prompt: 'publish all drafts',
      })

      expect(status).toBe(200)
      expect(body.success).toBe(true)
      expect(body.data?.steps?.[0]?.status).toBe('completed')
    })

    it('handles workflow error and returns 400 AI_WORKFLOW_FAILED', async () => {
      mockRunAiWorkflow.mockRejectedValueOnce(new Error('Workflow execution error'))

      expectFailure(
        await send('workflow', { workflow: 'bulk_update', prompt: 'publish drafts' }),
        400,
        'AI_WORKFLOW_FAILED'
      )
    })
  })

  describe('AI import review routes', () => {
    it('keeps AI import review disabled by default for the launch release', async () => {
      expectFailure(
        await send('import-batches', { intent: 'turn brochure into content' }),
        404,
        'AI_IMPORT_REVIEW_DISABLED')
    })

    describe('when ENABLE_AI_IMPORT_REVIEW is true', () => {
      beforeEach(() => {
        mockWorkerEnv.ENABLE_AI_IMPORT_REVIEW = 'true'
      })

      it('creates an import batch (201)', async () => {
        mockAiImportService.createBatch.mockResolvedValue({ id: 'b1', intent: 'import brochure' })

        const { status, body } = await send('import-batches', { intent: 'import brochure' })

        expect(status).toBe(201)
        expect(body.success).toBe(true)
        expect(mockAiImportService.createBatch).toHaveBeenCalled()
      })

      it('returns 400 when createBatch throws', async () => {
        mockAiImportService.createBatch.mockRejectedValue(new Error('invalid batch'))

        const { status, body } = await send('import-batches', { intent: 'bad batch' })

        expect(status).toBe(400)
        expect(body.error?.code).toBe('AI_IMPORT_BATCH_FAILED')
      })

      it('adds text and asset sources to an import batch', async () => {
        mockAiImportService.addSource.mockResolvedValue({ id: 'src-1' })

        const resText = await send('import-batches/b1/sources', { kind: 'text', text: 'some content' })
        expect(resText.status).toBe(201)

        const resAsset = await send('import-batches/b1/sources', {
          kind: 'asset',
          existingAssetId: 'a1',
        })
        expect(resAsset.status).toBe(201)
      })

      it('adds file multipart source to an import batch', async () => {
        mockAiImportService.addSource.mockResolvedValue({ id: 'src-file' })

        const formData = new FormData()
        formData.append('file', new File(['hello'], 'test.txt', { type: 'text/plain' }))

        const formBytes = await new Response(formData).arrayBuffer()
        const response = await app.handle(
          new Request('http://localhost/api/admin/ai/import-batches/b1/sources', {
            method: 'POST',
            headers: { 'content-length': String(formBytes.byteLength) },
            body: formData,
          })
        )

        expect(response.status).toBe(201)
      })

      it('handles multipart error when file is missing', async () => {
        const formData = new FormData()

        const formBytes = await new Response(formData).arrayBuffer()
        const response = await app.handle(
          new Request('http://localhost/api/admin/ai/import-batches/b1/sources', {
            method: 'POST',
            headers: { 'content-length': String(formBytes.byteLength) },
            body: formData,
          })
        )

        expect(response.status).toBe(400)
        const body = (await response.json()) as AiCommandResponseBody
        expect(body.error?.code).toBe('AI_IMPORT_SOURCE_FAILED')
      })

      it('analyzes an import batch', async () => {
        mockAiImportService.analyze.mockResolvedValue({ status: 'analyzed' })

        const { status } = await send('import-batches/b1/analyze')

        expect(status).toBe(200)
      })

      it('fetches batch detail and handles not found error', async () => {
        mockAiImportService.getBatchDetail.mockResolvedValueOnce({ id: 'b1' })

        const resFound = await send('import-batches/b1?page=1&perPage=10', undefined, 'GET')
        expect(resFound.status).toBe(200)

        mockAiImportService.getBatchDetail.mockRejectedValueOnce(new Error('Batch missing'))
        const resNotFound = await send('import-batches/b-missing', undefined, 'GET')
        expect(resNotFound.status).toBe(404)
      })

      it('updates a suggestion', async () => {
        mockAiImportService.updateSuggestion.mockResolvedValueOnce({ id: 's1', status: 'accepted' })

        const resUpdate = await send('suggestions/s1', { status: 'accepted' }, 'PATCH')

        expect(resUpdate.status).toBe(200)

        mockAiImportService.updateSuggestion.mockRejectedValueOnce(new Error('Update failed'))
        const resFail = await send('suggestions/s1', { status: 'rejected' }, 'PATCH')
        expect(resFail.status).toBe(400)
      })

      it('handles analyze error gracefully', async () => {
        mockAiImportService.analyze.mockRejectedValueOnce(new Error('Analyze failed'))

        expectFailure(await send('import-batches/b1/analyze'), 400, 'AI_IMPORT_ANALYZE_FAILED')
      })

      it('handles getBatchDetail error when batch is not found', async () => {
        mockAiImportService.getBatchDetail.mockRejectedValueOnce(new Error('Not found'))

        expectFailure(
          await send('import-batches/b1', undefined, 'GET'),
          404,
          'AI_IMPORT_BATCH_NOT_FOUND')
      })

      it('performs dry-run and apply on suggestion sets', async () => {
        mockAiImportService.dryRunSuggestionSet.mockResolvedValueOnce({ dryRunHash: 'hash123' })
        const resDryRun = await send('suggestion-sets/set1/dry-run')
        expect(resDryRun.status).toBe(200)

        mockAiImportService.dryRunSuggestionSet.mockRejectedValueOnce(new Error('Dry run failed'))
        const resDryRunFail = await send('suggestion-sets/set1/dry-run')
        expect(resDryRunFail.status).toBe(400)
        expect(resDryRunFail.body.error?.code).toBe('AI_IMPORT_DRY_RUN_FAILED')

        mockAiImportService.applySuggestionSet.mockResolvedValueOnce({ applied: true })
        const resApply = await send('suggestion-sets/set1/apply', { dryRunHash: 'hash123' })
        expect(resApply.status).toBe(200)

        mockAiImportService.applySuggestionSet.mockRejectedValueOnce(new Error('Apply error'))
        const resApplyFail = await send('suggestion-sets/set1/apply', { dryRunHash: 'hash123' })
        expect(resApplyFail.status).toBe(400)
      })
    })
  })
})
