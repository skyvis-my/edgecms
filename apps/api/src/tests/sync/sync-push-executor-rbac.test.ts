/**
 * ROUND 5 / ROOT LANDING — a `/push` is a user acting, not a machine.
 *
 * `EXECUTOR_GATED_SOURCES` (engine.ts:257) gated only 'admin' and 'ai', and its
 * comment named 'sync' a trusted *machine* source. But `source: 'sync'` has
 * exactly one producer in the whole tree — sync.service.ts:235 — and that runs
 * behind `POST /api/admin/sync/push`, whose only guard is `auth: true`. The
 * userId in the envelope is the authenticated caller's. So the "machine flow"
 * exemption was an RBAC hole: a `viewer` could create/update/delete entries
 * through `/push` on the exact same command types that
 * `POST /api/admin/commands` refuses for them.
 *
 * Real D1, real controller, real engine. Assertions are row counts: a denial
 * that still writes is not a denial.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { changeLog, collections, entries, user } from '@/database/schema'
import { eventBus } from '@/webhooks/event-bus'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-r5-rbac'
const NOW = '2026-01-01T00:00:00.000Z'
const VIEWER = 'r5-viewer'
const OWNER = 'r5-owner'

const kvStub = {
  get: async () => null,
  put: async () => {},
  delete: async () => {},
  list: async () => ({ keys: [] }),
} as unknown as KVNamespace

let harness: RealD1Harness
let db: Database
const dbHolder = { db: null as Database | null }

vi.mock('cloudflare:workers', () => ({ env: {} }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive({ request }: { request: Request }) {
        const id = request.headers.get('x-test-user') ?? VIEWER
        return { user: { id, name: id, email: `${id}@r5.test` } }
      },
    },
  }),
}))
vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: (ctx: Record<string, unknown> | null) => {
    if (!ctx || typeof ctx !== 'object') return false
    ctx.tenant = { tenant: { id: TENANT, slug: 'r5rbac', name: 'R5', status: 'active' } }
    return true
  },
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: dbHolder.db, kv: kvStub, r2: {} as R2Bucket }),
}))
vi.mock('@/sync/sync-events', () => ({
  subscribeSyncEvents: () => () => {},
  publishSyncEvent: () => {},
}))

const { syncController } = await import('../../sync/sync.controller')
const app = new Elysia().use(syncController)

type PushResult = {
  index: number
  status: string
  error?: { code?: string; message?: string }
}

async function pushAs(
  userId: string,
  commands: unknown[]
): Promise<{ status: number; results: PushResult[] }> {
  const response = await app.handle(
    new Request('http://localhost/api/admin/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': userId },
      body: JSON.stringify({ commands }),
    })
  )
  const body = (await response.json()) as { data?: { results?: PushResult[] } }
  return { status: response.status, results: body.data?.results ?? [] }
}

function createCommand() {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', slug: 'via-sync', data: { title: { en: 'Via Sync' } } },
    timestamp: NOW,
  }
}

function updateCommand() {
  return {
    type: 'updateEntry',
    payload: { entryId: 'e1', data: { title: { en: 'Hijacked' } } },
    timestamp: NOW,
  }
}

function deleteCommand() {
  return { type: 'deleteEntry', payload: { entryId: 'e1' }, timestamp: NOW }
}

async function snapshot() {
  const [entryRows, changeRows] = await Promise.all([
    db.select({ id: entries.id, data: entries.data }).from(entries),
    db.select({ id: changeLog.id }).from(changeLog),
  ])
  return {
    entryIds: entryRows.map((row) => row.id).sort(),
    seededTitle: entryRows.find((row) => row.id === 'e1')?.data,
    changeLog: changeRows.length,
  }
}

async function seedUser(id: string, role: string) {
  await db.insert(user).values({
    id,
    name: id,
    email: `${id}@r5.test`,
    role,
    emailVerified: true,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  })
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  dbHolder.db = db
  await db.insert(collections).values({
    id: 'c1',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: [{ name: 'title', type: 'text', required: false, localizable: true }],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await db.insert(entries).values({
    id: 'e1',
    collectionId: 'c1',
    slug: 'seeded',
    status: 'draft',
    data: { title: { en: 'Seeded' } },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: TENANT,
  })
  await seedUser(VIEWER, 'viewer')
  await seedUser(OWNER, 'owner')
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  harness?.close()
  dbHolder.db = null
})

describe('sync push executor RBAC (real D1)', () => {
  it('refuses createEntry from a viewer-role caller', async () => {
    const before = await snapshot()
    const { results } = await pushAs(VIEWER, [createCommand()])
    const after = await snapshot()

    expect(results[0]?.status).toBe('failed')
    expect(after.entryIds).toEqual(before.entryIds)
    expect(after.changeLog).toBe(0)
  })

  it('refuses updateEntry and deleteEntry from a viewer-role caller', async () => {
    const before = await snapshot()
    await pushAs(VIEWER, [updateCommand(), deleteCommand()])
    const after = await snapshot()

    expect(after.entryIds).toEqual(before.entryIds)
    expect(after.seededTitle).toEqual(before.seededTitle)
    expect(after.changeLog).toBe(0)
  })

  it('still applies the same commands for a role that may mutate', async () => {
    const before = await snapshot()
    const { results } = await pushAs(OWNER, [createCommand()])
    const after = await snapshot()

    // The gate must deny viewers, not disable device sync.
    expect(results[0]?.status).toBe('success')
    expect(after.entryIds.length).toBe(before.entryIds.length + 1)
    expect(after.changeLog).toBeGreaterThan(0)
  })

  it('reports the same refusal the commands endpoint gives', async () => {
    const { results } = await pushAs(VIEWER, [createCommand()])
    const error = results[0]?.error

    // engine.ts:376 builds this message and forbiddenCommandResult stamps
    // FORBIDDEN; the push path must surface the same refusal, not a bare 200.
    expect(error?.code).toBe('FORBIDDEN')
    expect(String(error?.message)).toContain("is not allowed to execute 'createEntry'")
  })
})
