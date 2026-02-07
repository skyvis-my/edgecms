import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

type AiCommandResponseBody = {
  success: boolean
  data?: { commands: Array<{ actor: { userId: string } }> }
  error?: { code: string }
}

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockGenerateCommands = vi.fn()
const mockExecuteCommand = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockKv, MEDIA: {} as R2Bucket },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      resolve() {
        return { user: { id: 'u1' } }
      },
    },
  }),
}))

vi.mock('../../ai/ai.service', () => ({ generateCommands: mockGenerateCommands }))
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))

const { aiController } = await import(`../../ai/ai.controller?bypass=${Date.now()}`)

describe('aiController', () => {
  const app = new Elysia().use(aiController)

  beforeEach(() => vi.clearAllMocks())

  it('returns generated commands in dryRun mode', async () => {
    mockGenerateCommands.mockResolvedValue({
      commands: [
        {
          type: 'createEntry',
          payload: {},
          actor: { userId: 'ignored', source: 'ai' },
          timestamp: new Date().toISOString(),
        },
      ],
      explanation: 'Will create',
    })

    const response = await app.handle(
      new Request('http://localhost/api/admin/ai/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'create post', dryRun: true }),
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as AiCommandResponseBody
    expect(body.success).toBe(true)
    expect(body.data?.commands[0]?.actor.userId).toBe('u1')
  })

  it('executes commands and stops on first failed result', async () => {
    mockGenerateCommands.mockResolvedValue({
      commands: [
        {
          type: 'createEntry',
          payload: {},
          actor: { userId: 'x', source: 'ai' },
          timestamp: new Date().toISOString(),
        },
        {
          type: 'updateEntry',
          payload: {},
          actor: { userId: 'x', source: 'ai' },
          timestamp: new Date().toISOString(),
        },
      ],
      explanation: 'Run two',
    })

    mockExecuteCommand
      .mockResolvedValueOnce({ status: 'success', type: 'createEntry', data: { id: 'e1' } })
      .mockResolvedValueOnce({
        status: 'failed',
        type: 'updateEntry',
        error: { code: 'INTERNAL_ERROR', message: 'nope' },
      })

    const response = await app.handle(
      new Request('http://localhost/api/admin/ai/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'do work' }),
      })
    )

    expect(response.status).toBe(500)
    const body = (await response.json()) as AiCommandResponseBody
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('EXECUTION_FAILED')
  })

  it('maps generation exceptions to AI_GENERATION_FAILED (400)', async () => {
    mockGenerateCommands.mockRejectedValue(new Error('provider unavailable'))

    const response = await app.handle(
      new Request('http://localhost/api/admin/ai/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'fail' }),
      })
    )

    expect(response.status).toBe(400)
    const body = (await response.json()) as AiCommandResponseBody
    expect(body.error?.code).toBe('AI_GENERATION_FAILED')
  })
})
