import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockExecuteCommand = vi.fn()
let mockUserEmail: string | undefined

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: mockDb,
    CACHE: mockKv,
    MEDIA: {} as R2Bucket,
    SUPER_ADMIN_EMAILS: 'root@example.com',
  },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'auth-user-1', email: mockUserEmail } }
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
    mockUserEmail = undefined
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

  it('accepts admin app commands without a client-supplied user ID', async () => {
    const response = await post({ ...baseBody, actor: { source: 'admin' } })

    expect(response.status).toBe(200)
    const [, envelope] = mockExecuteCommand.mock.calls[0]!
    expect(envelope.actor).toEqual({ source: 'admin', userId: 'auth-user-1' })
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

  // R2-D3: the engine must see the same email super-admin signal the HTTP
  // boundary used (auth/api-security.plugin.ts), so the controller threads
  // isSuperAdminEmail(user.email, SUPER_ADMIN_EMAILS) into the context.
  it('threads the boundary super-admin email signal into the engine context', async () => {
    mockUserEmail = 'root@example.com'
    const response = await post(baseBody)
    expect(response.status).toBe(200)
    const [engineCtx] = mockExecuteCommand.mock.calls[0]!
    expect(engineCtx.actorSuperAdminByEmail).toBe(true)
  })

  it('marks non-configured emails as not super-admin for the engine context', async () => {
    mockUserEmail = 'someone@example.com'
    const response = await post(baseBody)
    expect(response.status).toBe(200)
    const [engineCtx] = mockExecuteCommand.mock.calls[0]!
    expect(engineCtx.actorSuperAdminByEmail).toBe(false)
  })
})
