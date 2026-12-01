/**
 * ROUND 9 LANE ρ — the COMMANDS HTTP response must not certify a cache purge it
 * cannot confirm.
 *
 * `commands.controller.ts` maps `ctx.invalidatedCacheTags` onto the response
 * headers `Cache-Tag-Purge`, `X-Cache-Tag-Purge` and `CF-Cache-Purge` (a caller —
 * and, if wired, Cloudflare's purge path — reads that as "these tags WERE purged").
 * The engine now withholds that field whenever the KV invalidation threw, reported
 * per-tag failures, or was never attempted, and instead records
 * `ctx.cachePurgeFailedTags`. This file pins the controller half of the contract at
 * the same seam `publish-cache-purge-revalidate.test.ts` uses (full Elysia
 * controller, engine mocked at the module boundary):
 *
 *  (1) failure marker set, no certification -> the three purge headers are ABSENT
 *      and an explicit `X-Cache-Purge-Failed[-Tags]` signal is present; status
 *      stays 200 because the mutation itself committed and must never read as a
 *      failed write.
 *  (2) certification present, no failure   -> headers behave exactly as before
 *      (proves the fix does not simply disable the feature).
 *  (3) both present (transaction: one sub failed, a later sub confirmed) -> the
 *      confirmed tags are certified AND the failed tags are still signalled.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
} as unknown as D1Database

const mockKv = {
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
} as unknown as KVNamespace

const mockExecuteCommand = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: mockDb,
    CACHE: mockKv,
    MEDIA: {} as R2Bucket,
  },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'admin-user-1' } }
      },
    },
  }),
}))

vi.mock('../../commands/engine', () => ({
  executeCommand: (...args: unknown[]) => mockExecuteCommand(...args),
}))

const { commandsController } = await import(
  `../../commands/commands.controller?bypass=${Date.now()}`
)

const app = new Elysia().use(commandsController)

function successResult(type: string, entryId: string) {
  return {
    commandId: 'cmd-rho-1',
    type,
    status: 'success',
    data: { id: entryId, status: 'published', slug: 'first-post', collectionSlug: 'posts' },
    executedAt: new Date().toISOString(),
  }
}

async function postCommand(entryId = 'post-100') {
  return app.handle(
    new Request('http://localhost/api/admin/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'publishNow',
        payload: { entryId },
        actor: { userId: 'admin-user-1', source: 'admin' },
        timestamp: new Date().toISOString(),
      }),
    })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('r9-rho commands response: purge headers only certify confirmed invalidations', () => {
  it('a failed purge produces NO Cache-Tag-Purge/CF-Cache-Purge certification and an explicit failure marker (status stays 2xx)', async () => {
    mockExecuteCommand.mockImplementation(async (ctx: Record<string, unknown>) => {
      // Engine post-fix shape: certification withheld, failure recorded.
      ctx.cachePurgeFailedTags = ['collection:posts', 'entry:post-100']
      return successResult('publishNow', 'post-100')
    })

    const response = await postCommand()

    // Committed mutation: never turned into a 500 that suggests the write failed.
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-tag-purge')).toBeNull()
    expect(response.headers.get('x-cache-tag-purge')).toBeNull()
    expect(response.headers.get('cf-cache-purge')).toBeNull()

    expect(response.headers.get('x-cache-purge-failed')).toBe('2')
    const failedTags = response.headers.get('x-cache-purge-failed-tags')
    expect(failedTags).toContain('collection:posts')
    expect(failedTags).toContain('entry:post-100')
  })

  it('a confirmed purge still certifies through all three headers and carries no failure marker', async () => {
    mockExecuteCommand.mockImplementation(async (ctx: Record<string, unknown>) => {
      ctx.invalidatedCacheTags = ['collection:posts', 'entry:post-100']
      return successResult('publishNow', 'post-100')
    })

    const response = await postCommand()

    expect(response.status).toBe(200)
    const purge = response.headers.get('cache-tag-purge')
    expect(purge).toBe('collection:posts,entry:post-100')
    expect(response.headers.get('x-cache-tag-purge')).toBe(purge)
    expect(response.headers.get('cf-cache-purge')).toBe(purge)
    expect(response.headers.get('x-cache-purge-failed')).toBeNull()
    expect(response.headers.get('x-cache-purge-failed-tags')).toBeNull()
  })

  it('a transaction with one failed and one confirmed sub certifies ONLY the confirmed tags and still flags the failed ones', async () => {
    mockExecuteCommand.mockImplementation(async (ctx: Record<string, unknown>) => {
      ctx.invalidatedCacheTags = ['entry:post-101']
      ctx.cachePurgeFailedTags = ['collection:posts']
      return successResult('publishNow', 'post-101')
    })

    const response = await postCommand()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-tag-purge')).toBe('entry:post-101')
    expect(response.headers.get('x-cache-purge-failed')).toBe('1')
    expect(response.headers.get('x-cache-purge-failed-tags')).toBe('collection:posts')
  })

  it('a success result with no cache tags at all certifies nothing and flags nothing ("nothing to purge" stays distinguishable from "failed")', async () => {
    mockExecuteCommand.mockImplementation(async () => successResult('publishNow', 'post-100'))

    const response = await postCommand()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-tag-purge')).toBeNull()
    expect(response.headers.get('x-cache-purge-failed')).toBeNull()
    expect(response.headers.get('x-cache-purge-failed-tags')).toBeNull()
  })
})
