import { mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

export const JWT_SECRET = 'test-jwt-secret-at-least-32-chars!!'

export type StubAuthUser = { id: string; role?: string; email?: string }

export interface WorkerEnvStub {
  db: D1Database
  kv: KVNamespace
  r2: R2Bucket
  env: Record<string, unknown>
  setAuthUser: (user: StubAuthUser) => void
}

export function stubWorkerEnvAuth(initialUser: StubAuthUser): WorkerEnvStub {
  const db = {} as D1Database
  const kv = {} as KVNamespace
  const r2 = {} as R2Bucket
  const env: Record<string, unknown> = { DB: db, CACHE: kv, MEDIA: r2 }
  let authUser = initialUser

  vi.mock('cloudflare:workers', () => ({ env }))
  vi.mock('@/auth/auth.middleware', () => ({
    betterAuthPlugin: new Elysia().macro({
      auth: {
        derive() {
          return { user: authUser }
        },
      },
    }),
  }))

  return {
    db,
    kv,
    r2,
    env,
    setAuthUser(user) {
      authUser = user
    },
  }
}

const BETTER_AUTH_SECRET = 'test-better-auth-secret-at-least-32'
const SUPER_ADMIN_EMAILS = 'root@example.com'

export function stubAuthEnv(options: { db?: D1Database; env?: Record<string, unknown> } = {}) {
  const mockEnv: Record<string, unknown> = {
    DB: options.db ?? ({ prepare: vi.fn() } as unknown as D1Database),
    BETTER_AUTH_SECRET,
    SUPER_ADMIN_EMAILS,
    ...options.env,
  }
  mock.module('cloudflare:workers', () => ({ env: mockEnv }))

  const mockGetSession = vi.fn(async (): Promise<unknown> => null)
  const fakeAuth = {
    handler: () => new Response(null, { status: 404 }),
    api: { getSession: mockGetSession },
  }
  mock.module('@/auth/auth', () => ({
    createAuth: () => fakeAuth,
    createAuthForEnv: () => fakeAuth,
  }))

  const tenantRow = {
    id: 'tenant-1',
    slug: 'acme',
    name: 'Acme',
    status: 'active',
    mediaUploadMaxBytes: 5 * 1024 * 1024,
    mediaUploadMaxDimension: 2048,
    mediaAllowedMimeTypes: ['image/png'],
    requireMfa: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }

  return { mockEnv, mockGetSession, tenantRow }
}
