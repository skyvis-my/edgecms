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

async function fetchBootstrapStatus() {
  const app = await importApp()
  const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))
  expect(response.status).toBe(200)
  return response.json()
}

describe('GET /api/bootstrap/status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // R35 P3-J: anonymous callers no longer receive userCount (MAIN parity).
  it('returns onboarding required when no users exist', async () => {
    mockHasAnyUser.mockResolvedValue(false)
    const body = (await fetchBootstrapStatus()) as { needsOnboarding?: unknown; userCount?: unknown }
    expect(body.needsOnboarding).toBe(true)
    expect(body.userCount).toBeUndefined()
  })

  it('returns onboarding not required when users exist', async () => {
    mockHasAnyUser.mockResolvedValue(true)
    const body = (await fetchBootstrapStatus()) as { needsOnboarding?: unknown; userCount?: unknown }
    expect(body.needsOnboarding).toBe(false)
    expect(body.userCount).toBeUndefined()
  })

  // Was: 'fails safe to onboarding required on repository error' pinning
  // 200 {needsOnboarding:true}. A failed probe is "could not look", not
  // "instance is empty": asserting needsOnboarding with a success status
  // routed every existing user to setup during any D1 blip. Pin instead:
  // 503, no onboarding claim, no userCount, stable error code.
  it('reports unavailability, not onboarding, on repository error', async () => {
    mockCountAll.mockRejectedValue(new Error('db failed'))
    // R35 P3-J: anonymous path probes hasAnyUser — its failure is the 503.
    mockHasAnyUser.mockRejectedValue(new Error('db failed'))
    const app = await importApp()
    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))

    expect(response.status).toBe(503)
    const body = (await response.json()) as Record<string, unknown>
    expect(body.needsOnboarding).toBeUndefined()
    expect(body.userCount).toBeUndefined()
    expect(body.error).toBe('bootstrap_status_unavailable')
  })
})
