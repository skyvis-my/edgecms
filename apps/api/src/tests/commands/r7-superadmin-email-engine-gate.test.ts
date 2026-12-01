/**
 * ROUND 7 FINDING 2 (High) — the command engine's super-admin EMAIL gate must
 * agree with the HTTP gate.
 *
 * `auth/api-security.plugin.ts:456` grants `manage:all` from
 * `isSuperAdminEmail({ email, emailVerified }, parseSuperAdminEmails(...))` since
 * R6-F, and every other super-admin surface (assets / users / tenants / plugins /
 * system / sync / webhooks / public / tenant.middleware / app.ts) resolves the
 * grant through `superAdminEmailSubject(user)` or an explicit
 * `{ email, emailVerified }` subject. `commands/commands.controller.ts` was the
 * one hold-out: it called the DEPRECATED string tombstone
 * (`isSuperAdminEmail(typeof userEmail === 'string' ? userEmail : null, ...)`),
 * which is hard-wired to `false` (auth/super-admin.ts:68-79). Consequence, on the
 * exact fresh-deployment scenario another lane documented as R2-D3 — the owner
 * exists only in `SUPER_ADMIN_EMAILS` and their persisted role is `viewer`/null —
 * api-security admits the request and `authorizeCommandExecution`
 * (engine.ts:337-407) then denies it: every admin command answers
 * `403 FORBIDDEN`.
 *
 * The engine side was already correct (engine.rbac.test.ts:570 pins that
 * `ctx.actorSuperAdminByEmail: true` promotes a persisted `viewer`); only the
 * producer of the flag was inert. These tests therefore drive the REAL controller
 * against the REAL engine and REAL SQLite so the assertion is on the HTTP status
 * and the committed row, not on a mocked predicate.
 *
 * Widening is deliberately bounded and pinned in both directions:
 *  - verified + allowlisted + persisted viewer  -> allowed (the fix)
 *  - UNVERIFIED + allowlisted + persisted viewer -> still 403 (the R6-F rule)
 *  - verified + NOT allowlisted               -> still 403
 *  - verified + allowlisted but no allowlist configured -> still 403
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Elysia } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { collections, entries, user } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'r7sa-tenant'
const USER_ID = 'r7sa-user'
const COL = 'r7sa-col'
const NOW = '2026-01-01T00:00:00.000Z'
const ALLOWLISTED = 'root@example.com'

/** Per-request bindings, mutated in beforeEach so the mocks stay module-level. */
const holder: { db: Database | null; kv: KVNamespace | null; env: Record<string, unknown> } = {
  db: null,
  kv: null,
  env: { SUPER_ADMIN_EMAILS: ALLOWLISTED },
}
let mockUser: Record<string, unknown> = {}

vi.mock('@/tenants/with-tenant-bindings', () => ({
  // 'plugin' scope mirrors the real with-tenant-bindings declaration, which is
  // what makes the derived bindings visible inside commands.controller.
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: holder.env as never,
    tenantCtx: { tenant: { id: TENANT }, resources: { mode: 'shared' as const } },
    db: holder.db as unknown as Database,
    kv: holder.kv as unknown as KVNamespace,
    r2: {} as R2Bucket,
  })),
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive() {
        return { user: mockUser }
      },
    },
  }),
}))

const { commandsController } = await import(
  `../../commands/commands.controller?lane=r7sa&bypass=${Date.now()}`
)

const app = new Elysia().use(commandsController)

function makeKv(): KVNamespace {
  const store = new Map<string, string>()
  return {
    async get(key: string) {
      return store.get(String(key)) ?? null
    },
    async put(key: string, value: string) {
      store.set(String(key), String(value))
    },
    async delete(key: string) {
      store.delete(String(key))
    },
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null }
    },
  } as unknown as KVNamespace
}

let harness: RealD1Harness
let db: Database

async function entryCount() {
  return (await db.select({ id: entries.id }).from(entries).all()).length
}

async function postCreateEntry() {
  return app.handle(
    new Request('http://localhost/api/admin/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'createEntry',
        payload: { collectionId: COL, data: { title: 'Owned by the env allowlist' } },
        actor: { userId: 'spoofed', source: 'admin' },
        timestamp: new Date().toISOString(),
      }),
    })
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  holder.db = db
  holder.kv = makeKv()
  holder.env = { SUPER_ADMIN_EMAILS: ALLOWLISTED }
  mockUser = {}

  await db.insert(collections).values({
    id: COL,
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts-r7sa',
    fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
    supportedLocales: ['en'],
    defaultLocale: 'en',
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
})

afterEach(() => harness?.close())

async function seedUser(role: string, emailVerified: boolean) {
  await db.insert(user).values({
    id: USER_ID,
    email: ALLOWLISTED,
    name: 'R7SA',
    role,
    emailVerified,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
  mockUser = { id: USER_ID, email: ALLOWLISTED, emailVerified, role }
}

describe('R7 findings: engine email gate == HTTP email gate', () => {
  it('A: executes an admin command for an allowlisted VERIFIED owner whose persisted role is viewer', async () => {
    await seedUser('viewer', true)
    const response = await postCreateEntry()
    if (response.status !== 201) {
      throw new Error(`expected 201, got ${response.status}: ${await response.text()}`)
    }
    expect(await entryCount()).toBe(1)
  })

  it('B: still denies an allowlisted but UNVERIFIED address (no privilege widening)', async () => {
    await seedUser('viewer', false)
    const response = await postCreateEntry()
    expect(response.status).toBe(403)
    expect(await entryCount()).toBe(0)
  })

  it('C: still denies a verified address that is not on the allowlist', async () => {
    await seedUser('viewer', true)
    mockUser = { ...mockUser, email: 'someone-else@example.com' }
    const response = await postCreateEntry()
    expect(response.status).toBe(403)
    expect(await entryCount()).toBe(0)
  })

  it('D: still denies when SUPER_ADMIN_EMAILS is not configured', async () => {
    await seedUser('viewer', true)
    holder.env = {}
    const response = await postCreateEntry()
    expect(response.status).toBe(403)
    expect(await entryCount()).toBe(0)
  })

  it('E: a persisted admin still executes (the ordinary role path is untouched)', async () => {
    await seedUser('admin', false)
    holder.env = {}
    const response = await postCreateEntry()
    expect(response.status).toBe(201)
    expect(await entryCount()).toBe(1)
  })
})

/**
 * Copy-enumeration guard: the grant rule lives in ONE predicate, so no caller may
 * hand it a bare email string again. Every non-test call site must pass either
 * `superAdminEmailSubject(...)`, an explicit `{ email, emailVerified }` subject, or
 * a documented whole-row object (a DB row carries `emailVerified`, so the subject
 * fields still travel together).
 */
describe('R7 findings: no raw-string isSuperAdminEmail call site survives', () => {
  const srcRoot = join(import.meta.dir, '..', '..')
  const ROW_SUBJECT_ALLOWLIST = new Set(['row'])

  function listTsFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        listTsFiles(full, out)
      } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
        out.push(full)
      }
    }
    return out
  }

  it('every production call passes a subject carrying verification evidence', () => {
    const offenders: string[] = []
    const inspected: string[] = []
    for (const file of listTsFiles(srcRoot)) {
      if (file.endsWith('.test.ts')) continue
      if (file.endsWith('auth/super-admin.ts')) continue
      const text = readFileSync(file, 'utf8')
      const callRe = /isSuperAdminEmail\(([\s\S]{0,240})/g
      let match: RegExpExecArray | null
      while ((match = callRe.exec(text)) !== null) {
        const after = match[1] as string
        const firstArg = after.slice(0, after.indexOf(','))
        inspected.push(`${file}:${firstArg.trim().slice(0, 40)}`)
        const ok =
          firstArg.includes('superAdminEmailSubject') ||
          firstArg.includes('{') ||
          ROW_SUBJECT_ALLOWLIST.has(firstArg.trim())
        if (!ok) offenders.push(`${file} -> isSuperAdminEmail(${firstArg.trim()}…`)
      }
    }
    expect(inspected.length).toBeGreaterThan(5)
    if (offenders.length > 0) {
      throw new Error(`raw-string super-admin email grant:\n${offenders.join('\n')}`)
    }
  })
})
