import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { hashPassword } from 'better-auth/crypto'
import { createDb } from '@/database/db'
import { account, tenants, tenantUsers, user } from '@/database/schema'
import { createMockEnv } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const apiOrigin = 'http://localhost'
const adminOrigin = 'http://localhost:4173'
const endpoint = `${apiOrigin}/api/me/tenants`
const password = crypto.randomUUID()
const env = createMockEnv({
  ENVIRONMENT: 'development',
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  CORS_ALLOWED_ORIGINS: adminOrigin,
  JWT_REQUIRED_FOR_ADMIN: 'false',
})

mock.module('cloudflare:workers', () => ({ env }))
const { createApp } = await import('@/app')
const app = createApp()
let harness: RealD1Harness
let editorCookie: string
let unassignedCookie: string

async function signIn(email: string): Promise<string> {
  const payload = JSON.stringify({ email, password })
  const response = await app.handle(new Request(`${apiOrigin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: apiOrigin,
      'content-length': String(new TextEncoder().encode(payload).byteLength),
    },
    body: payload,
  }))
  expect(response.status).toBe(200)
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
  expect(cookie).not.toBe('')
  return cookie
}

beforeAll(async () => {
  harness = await createRealD1()
  env.DB = harness.db
  const db = createDb(harness.db)
  const now = new Date()
  const timestamp = now.toISOString()
  const ids = ['editor', 'other-editor', 'unassigned']
  await db.insert(user).values(ids.map((id) => ({
    id, name: id, email: `${id}@example.test`, role: 'editor', createdAt: now, updatedAt: now,
  })))
  const passwordHash = await hashPassword(password)
  await db.insert(account).values(ids.map((id) => ({
    id: `${id}-login`, accountId: id, providerId: 'credential', userId: id,
    password: passwordHash, createdAt: now, updatedAt: now,
  })))
  await db.insert(tenants).values(['assigned', 'inactive', 'other'].map((slug) => ({
    id: `${slug}-id`, slug, name: `${slug} workspace`,
    status: slug === 'inactive' ? 'inactive' : 'active',
    localeCatalog: ['en'], mediaAllowedMimeTypes: ['image/png'],
    createdAt: timestamp, updatedAt: timestamp,
  })))
  await db.insert(tenantUsers).values([
    { tenantId: 'assigned-id', userId: 'editor', role: 'editor', createdAt: timestamp },
    { tenantId: 'inactive-id', userId: 'editor', role: 'editor', createdAt: timestamp },
    { tenantId: 'other-id', userId: 'other-editor', role: 'editor', createdAt: timestamp },
  ])
  editorCookie = await signIn('editor@example.test')
  unassignedCookie = await signIn('unassigned@example.test')
})

afterAll(() => harness?.close())

describe('GET /api/me/tenants', () => {
  it('requires an authenticated session', async () => {
    const response = await app.handle(new Request(endpoint))
    expect(response.status).toBe(401)
  })

  it('returns only the signed-in editor’s active workspace summaries', async () => {
    const response = await app.handle(new Request(endpoint, {
      headers: { Cookie: editorCookie, Origin: adminOrigin },
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true,
      data: [{ id: 'assigned-id', name: 'assigned workspace', slug: 'assigned' }],
    })
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(adminOrigin)
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('returns an empty list when the signed-in user has no memberships', async () => {
    const response = await app.handle(new Request(endpoint, { headers: { Cookie: unassignedCookie } }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, data: [] })
  })

  it('keeps the global tenant list restricted to super administrators', async () => {
    const response = await app.handle(new Request(`${apiOrigin}/api/admin/tenants`, {
      headers: { Cookie: editorCookie },
    }))
    expect(response.status).toBe(403)
  })
})
