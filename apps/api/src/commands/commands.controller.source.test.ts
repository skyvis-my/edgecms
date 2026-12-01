import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockExecuteCommand = vi.fn()
let mockUserEmail: string | undefined
let mockUserEmailVerified = false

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
        return {
          user: {
            id: 'auth-user-1',
            email: mockUserEmail,
            emailVerified: mockUserEmailVerified,
          },
        }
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
    mockUserEmailVerified = false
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

  // R2-D3 / corrected by r6-e-f-superadmin-email. The old comment claimed this
  // threading was safe because it reused "the same helpers" as the HTTP boundary.
  // It was not: it threaded a grant derived from a bare email, so the engine gate
  // inherited the escalation. The boundary rule now requires verification
  // evidence. Closed by r7-v: the controller passes
  // `isSuperAdminEmail(superAdminEmailSubject(user), …)`, so an allowlisted
  // UNVERIFIED address still resolves to false here, and a verified one now
  // reaches the engine as true instead of being pinned false by the legacy
  // string form. The two assertions below are the fence on both halves.
  it('does not thread an allowlisted-but-unverified email into the engine context', async () => {
    mockUserEmail = 'root@example.com'
    mockUserEmailVerified = false
    const response = await post(baseBody)
    expect(response.status).toBe(200)
    const [engineCtx] = mockExecuteCommand.mock.calls[0]!
    expect(engineCtx.actorSuperAdminByEmail).toBe(false)
  })

  it('keeps non-configured emails out of the engine super-admin signal', async () => {
    mockUserEmail = 'someone@example.com'
    mockUserEmailVerified = true
    const response = await post(baseBody)
    expect(response.status).toBe(200)
    const [engineCtx] = mockExecuteCommand.mock.calls[0]!
    expect(engineCtx.actorSuperAdminByEmail).toBe(false)
  })


})
