import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'

const mockCountAll = vi.fn()
const mockHasAnyUser = vi.fn()
const mockWorkerEnv = {
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  MEDIA: {} as R2Bucket,
  ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
  PUBLISH_SCHEDULER: {} as DurableObjectNamespace,
  WEBHOOK_QUEUE: {} as Queue,
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
}

mock.module('cloudflare:workers', () => ({ env: mockWorkerEnv }))
mock.module('@/users/users.repository', () => ({
  usersRepository: {
    countAll: mockCountAll,
    hasAnyUser: mockHasAnyUser,
  },
}))

async function importApp() {
  const mod = await import(`@/main?bootstrap-status=${Date.now()}`)
  return mod.default as { handle: (request: Request) => Promise<Response> }
}

describe('GET /api/bootstrap/status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns onboarding required when no users exist', async () => {
    mockHasAnyUser.mockResolvedValue(false)
    const app = await importApp()

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))
    expect(response.status).toBe(200)

    const body = (await response.json()) as { needsOnboarding: boolean; userCount?: number }
    // Anonymous callers learn only whether onboarding is required; userCount
    // is gated behind authentication and must not leak to anonymous requests.
    expect(body).toEqual({ needsOnboarding: true })
    expect(body.userCount).toBeUndefined()
  })

  it('returns onboarding not required when users exist', async () => {
    mockHasAnyUser.mockResolvedValue(true)
    const app = await importApp()

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))
    expect(response.status).toBe(200)

    const body = (await response.json()) as { needsOnboarding: boolean; userCount?: number }
    expect(body).toEqual({ needsOnboarding: false })
    expect(body.userCount).toBeUndefined()
  })

  it('answers an anonymous request with the existence probe, never the aggregate', async () => {
    mockHasAnyUser.mockResolvedValue(true)
    const app = await importApp()

    await app.handle(new Request('http://localhost/api/bootstrap/status'))
    expect(mockHasAnyUser).toHaveBeenCalledTimes(1)
    expect(mockCountAll).not.toHaveBeenCalled()
  })

  it('reports unavailability, not onboarding, on repository error', async () => {
    mockHasAnyUser.mockRejectedValue(new Error('db failed'))
    const app = await importApp()

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))

    // This test previously pinned `200 {needsOnboarding:true}` and called it
    // "fails safe". It was not safe: a D1 outage asserted, with a success status,
    // that the instance was empty. Every visitor of a HEALTHY instance during a
    // blip was sent to onboarding, and no client could distinguish the outage
    // from a real first run because 200 means "the lookup succeeded".
    // Strictly stronger than the old assertion: it pins the status, the absence
    // of any onboarding claim, and that userCount is still withheld.
    expect(response.status).toBe(503)

    const body = (await response.json()) as Record<string, unknown>
    expect(body.needsOnboarding).toBeUndefined()
    expect(body.userCount).toBeUndefined()
    expect(body.error).toBe('bootstrap_status_unavailable')
  })

  it('withholds the aggregate and the claim alike when an authenticated probe errors', async () => {
    mockCountAll.mockRejectedValue(new Error('db failed'))
    const app = await importApp()

    const response = await app.handle(
      new Request('http://localhost/api/bootstrap/status', {
        headers: { authorization: 'Bearer not-a-real-session' },
      })
    )

    expect(response.status).toBe(503)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.needsOnboarding).toBeUndefined()
    expect(body.userCount).toBeUndefined()
  })
})
