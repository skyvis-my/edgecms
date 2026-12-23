import { describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

vi.mock('cloudflare:workers', () => ({
  env: { DB: {} as D1Database, CACHE: {} as KVNamespace, MEDIA: {} as R2Bucket },
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))
vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia(),
}))
vi.mock('../../ai/imports.service', () => ({
  aiImportService: {},
}))

const { rejectOversizedUploadRequest } = (await import(`../../assets/assets.controller`)) as any
const { rejectOversizedImportSourceRequest } = await import(
  `../../ai/ai-imports.controller`
)

function ctxFor(url: string, headers: Record<string, string> = {}, method = 'POST') {
  const set: { status?: unknown } = {}
  const request = new Request(url, { method, headers })
  return { ctx: { request, set }, set }
}

describe('upload pre-parse gate (411 fail-closed)', () => {
  const url = 'http://localhost/api/admin/assets/upload'

  it('refuses a missing Content-Length with 411', async () => {
    const { ctx, set } = ctxFor(url)
    const res = await await rejectOversizedUploadRequest(ctx)
    expect(set.status).toBe(411)
    expect(JSON.stringify(res)).toContain('LENGTH_REQUIRED')
  })

  it('refuses an invalid Content-Length with 411', async () => {
    const { ctx, set } = ctxFor(url, { 'content-length': 'not-a-number' })
    await rejectOversizedUploadRequest(ctx)
    expect(set.status).toBe(411)
  })

  it('refuses a declared length over the hard encoded budget with 413', async () => {
    // encodedUploadBudget(25MiB) = ceil(25MiB/3)*4 + 8KiB ≈ 34.96MB < 40MiB global ceiling
    const { ctx, set } = ctxFor(url, { 'content-length': String(36 * 1024 * 1024) })
    const res = await await rejectOversizedUploadRequest(ctx)
    expect(set.status).toBe(413)
    expect(JSON.stringify(res)).toContain('PAYLOAD_TOO_LARGE')
  })

  it('passes a declared length at the cap', async () => {
    const { ctx, set } = ctxFor(url, { 'content-length': String(5 * 1024 * 1024) })
    expect(await rejectOversizedUploadRequest(ctx)).toBeUndefined()
    expect(set.status).toBeUndefined()
  })

  it('ignores non-upload paths and non-POST methods', async () => {
    const other = ctxFor('http://localhost/api/admin/assets/search')
    expect(await rejectOversizedUploadRequest(other.ctx)).toBeUndefined()
    const get = ctxFor(url, {}, 'GET')
    expect(await rejectOversizedUploadRequest(get.ctx)).toBeUndefined()
  })
})

describe('ai import source pre-parse gate (411 fail-closed)', () => {
  const url = 'http://localhost/api/admin/import-batches/batch-1/sources'

  it('refuses a missing Content-Length with 411', async () => {
    const { ctx, set } = ctxFor(url, { 'content-type': 'application/json' })
    const res = rejectOversizedImportSourceRequest(ctx)
    expect(set.status).toBe(411)
    expect(res?.error.code).toBe('AI_IMPORT_LENGTH_REQUIRED')
  })

  it('refuses a JSON body over the text budget with 413', async () => {
    const { ctx, set } = ctxFor(url, {
      'content-type': 'application/json',
      'content-length': String(100_000 * 4 + 16 * 1024),
    })
    const res = rejectOversizedImportSourceRequest(ctx)
    expect(set.status).toBe(413)
    expect(res?.error.code).toBe('AI_IMPORT_SOURCE_TOO_LARGE')
  })

  it('refuses a multipart body over the file budget with 413', async () => {
    const { ctx, set } = ctxFor(url, {
      'content-type': 'multipart/form-data; boundary=x',
      'content-length': String(6_000_000),
    })
    const res = rejectOversizedImportSourceRequest(ctx)
    expect(set.status).toBe(413)
    expect(res?.error.code).toBe('AI_IMPORT_SOURCE_TOO_LARGE')
  })

  it('passes a declared length within budget', async () => {
    const { ctx, set } = ctxFor(url, {
      'content-type': 'application/json',
      'content-length': '1024',
    })
    expect(rejectOversizedImportSourceRequest(ctx)).toBeUndefined()
    expect(set.status).toBeUndefined()
  })
})
