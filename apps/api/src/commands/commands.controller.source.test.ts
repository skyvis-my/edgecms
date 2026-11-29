import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockExecuteCommand = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockKv, MEDIA: {} as R2Bucket },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'auth-user-1' } }
      },
    },
  }),
}))

vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

const { commandsController } = await import(
  `@/commands/commands.controller?bypass=${Date.now()}`
)

describe('commandsController server-owned actor', () => {
  const app = new Elysia().use(commandsController)

  const baseBody = {
    type: 'updateEntry',
    payload: { id: 'e1' },
    actor: { userId: 'spoofed', source: 'admin' },
    timestamp: new Date().toISOString(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteCommand.mockResolvedValue({
      status: 'success',
      type: 'updateEntry',
      data: { id: 'e1' },
    })
  })

  async function post(body: unknown) {
    return app.handle(
      new Request('http://localhost/api/admin/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  }

  it('forces actor.source to admin even when the caller claims an internal source', async () => {
    for (const source of ['sync', 'scheduler', 'ai']) {
      const response = await post({
        ...baseBody,
        actor: { userId: 'spoofed', source },
      })
      expect(response.status).toBe(200)
      const lastCall = mockExecuteCommand.mock.calls[mockExecuteCommand.mock.calls.length - 1]
      const [, envelope] = lastCall!
      expect(envelope.actor.source).toBe('admin')
      expect(envelope.actor.userId).toBe('auth-user-1')
    }
  })

  it('accepts envelopes without actor.source (schema no longer requires it)', async () => {
    const response = await post({
      ...baseBody,
      actor: { userId: 'spoofed' },
    })
    expect(response.status).toBe(200)
    const [, envelope] = mockExecuteCommand.mock.calls[0]!
    expect(envelope.actor.source).toBe('admin')
  })

  it('never forwards a caller-supplied top-level transactionId', async () => {
    const response = await post({ ...baseBody, transactionId: 'tx-smuggled' })
    expect(response.status).toBe(200)
    const [, envelope] = mockExecuteCommand.mock.calls[0]!
    expect(envelope.transactionId).toBeUndefined()
  })

  it('maps executor FORBIDDEN denials to HTTP 403', async () => {
    mockExecuteCommand.mockResolvedValueOnce({
      status: 'failed',
      type: 'updateEntry',
      error: { code: 'FORBIDDEN', message: 'Insufficient role' },
    })
    const response = await post(baseBody)
    expect(response.status).toBe(403)
  })
})