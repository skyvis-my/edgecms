import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockCreateAuth = vi.fn()
const firstUserQuery = vi.fn()
const mockEnv = {
  DB: {
    prepare: vi.fn(() => ({
      first: firstUserQuery,
    })),
  } as unknown as D1Database,
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
}

vi.mock('cloudflare:workers', () => ({
  env: mockEnv,
}))

vi.mock('./auth', () => ({
  createAuth: mockCreateAuth,
}))

describe('resolveActorFromSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    firstUserQuery.mockResolvedValue(null)
  })

  it('returns empty actor when no valid session exists', async () => {
    mockCreateAuth.mockReturnValue({
      api: { getSession: vi.fn(async () => null) },
    })
    const { resolveActorFromSession } = await import(`./rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(new Request('http://localhost/api/admin/collections'))

    expect(actor).toEqual({})
  })

  it('uses role from session when available', async () => {
    mockCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'u-1', email: 'first@example.com', role: 'editor' },
        })),
      },
    })
    const { resolveActorFromSession } = await import(`./rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(new Request('http://localhost/api/admin/collections'))

    expect(actor).toEqual({ actorId: 'u-1', actorRole: 'editor' })
  })

  it('promotes first registered user to admin when session role is missing', async () => {
    firstUserQuery.mockResolvedValue({ id: 'u-first' })
    mockCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'u-first', email: 'first@example.com' },
        })),
      },
    })
    const { resolveActorFromSession } = await import(`./rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(new Request('http://localhost/api/admin/collections'))

    expect(actor).toEqual({ actorId: 'u-first', actorRole: 'admin' })
  })
})
