/**
 * Round-5 lane c1-ai-import-apply — inbound bounds and tenant-checked asset sources.
 *
 * Defects pinned here (verified against the committed tree before editing):
 *  - item 4 (Medium): `POST /import-batches/:batchId/sources` declared only `params`
 *    and parsed the body itself (`request.formData()` / `request.json()`), so nothing
 *    bounded the request before it was buffered; `addSource` accepted an unbounded
 *    number of sources per batch even though `listSources` only ever reads the newest
 *    100; and the text leg ran `normalizeText` (a whole-buffer regex) BEFORE its size
 *    check.
 *  - item 5 (Low): the `kind:'asset'` leg stored `existingAssetId` with no existence
 *    or tenant check and echoed it back through `GET /import-batches/:batchId`, which
 *    makes the batch detail a cross-tenant asset-existence oracle.
 *
 * Real SQLite plus the real controller route, so "no new row" is a claim about the
 * database rather than a mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { aiImportBatches, aiImportSources, aiSuggestionSets, assets } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const mockWorkerEnv = {
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  MEDIA: { put: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
  ENABLE_AI_IMPORT_REVIEW: 'true',
}

vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: { derive: () => ({ user: { id: 'u1' } }) },
  }),
}))

const { aiImportsController, MAX_SOURCE_FILE_BYTES: controllerFileBytes, MAX_SOURCE_TEXT_BYTES: controllerTextBytes } =
  await import(`../../ai/ai-imports.controller?lane=c1b&bypass=${Date.now()}`)
const { rejectOversizedImportSourceRequest } = await import(
  `../../ai/ai-imports.controller?lane=c1b&bypass=${Date.now()}`
)
const { MAX_SOURCE_FILE_BYTES: serviceFileBytes, MAX_SOURCE_TEXT_BYTES: serviceTextBytes } = await import(
  `../../ai/imports.service?lane=c1b&bypass=${Date.now()}`
)

// No tenant context is resolved in this harness, so the route writes under the
// 'global' tenantScope fallback the repositories apply.
const TENANT = 'global'
const FOREIGN_TENANT = 'tenant-foreign'
const BATCH = 'c1b-batch-1'
const app = new Elysia().use(aiImportsController)

let harness: RealD1Harness
let db: Database

async function sourceCount(): Promise<number> {
  const rows = await db
    .select({ id: aiImportSources.id })
    .from(aiImportSources)
    .where(eq(aiImportSources.batchId, BATCH))
  return rows.length
}

async function seedBatch(sourceCountValue: number): Promise<void> {
  await db.insert(aiImportBatches).values({
    id: BATCH,
    tenantId: TENANT,
    createdByUserId: 'u1',
    status: 'ready_for_review',
    intent: 'import copy',
    targetCollectionSlug: 'products',
    sourceCount: sourceCountValue,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
}

async function seedSource(id: string): Promise<void> {
  await db.insert(aiImportSources).values({
    id,
    batchId: BATCH,
    tenantId: TENANT,
    kind: 'text',
    contentType: 'text/plain',
    extractionStatus: 'ready',
    extractedText: 'ready payload',
    expiresAt: '2026-02-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  })
}

async function seedAsset(id: string, tenantId: string): Promise<void> {
  await db.insert(assets).values({
    id,
    tenantId,
    filename: `${id}.png`,
    mimeType: 'image/png',
    size: 12,
    originalKey: `${tenantId}/originals/${id}.png`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
}

async function postSource(body: unknown, init: RequestInit = {}) {
  const serialized = JSON.stringify(body)
  const headers = new Headers({ 'content-type': 'application/json' })
  new Headers(init.headers as Record<string, string> | string[][] | undefined).forEach((v, k) =>
    headers.set(k, v)
  )
  if (!headers.has('content-length')) {
    headers.set('content-length', String(new TextEncoder().encode(serialized).byteLength))
  }
  const response = await app.handle(
    new Request(`http://localhost/import-batches/${BATCH}/sources`, {
      ...init,
      method: 'POST',
      headers,
      body: serialized,
    })
  )
  const payload = (await response.json().catch(() => null)) as {
    success?: boolean
    error?: { code?: string; message?: string }
  } | null
  return { response, payload }
}

beforeEach(async () => {
  vi.clearAllMocks()
  harness = await createRealD1()
  db = createDb(harness.db)
  mockWorkerEnv.DB = harness.db as unknown as D1Database
  await seedBatch(0)
})

afterEach(() => harness?.close())

describe('inbound size bound before the body is read (c1 item 4)', () => {
  it('keeps the controller request budget in step with the service payload ceilings', () => {
    // The controller restates these numbers (it may not import them from the service, which
    // other suites stub), so this is the only thing preventing silent drift.
    expect(controllerTextBytes).toBe(serviceTextBytes)
    expect(controllerFileBytes).toBe(serviceFileBytes)
  })


  it('refuses an over-budget declared body with 413 before the handler parses it', async () => {
    const { response, payload } = await postSource({ kind: 'text', text: 'tiny' }, {
      headers: { 'content-type': 'application/json', 'content-length': '9000000' },
    })
    expect(response.status).toBe(413)
    expect(payload?.error?.code).toBe('AI_IMPORT_SOURCE_TOO_LARGE')
    expect(await sourceCount()).toBe(0)
  })

  it('refuses a genuinely oversized JSON body with 413 and writes no source row', async () => {
    const { response } = await postSource({ kind: 'text', text: 'x'.repeat(600_000) })
    expect(response.status).toBe(413)
    expect(await sourceCount()).toBe(0)
  })

  it('still accepts a body inside the budget', async () => {
    const { response } = await postSource({ kind: 'text', text: 'perfectly normal copy' })
    expect(response.status).toBe(201)
    expect(await sourceCount()).toBe(1)
  })

  it('refuses an undeclared (chunked) body with 411 instead of falling through to buffered parse', () => {
    const stream = new ReadableStream({ start(controller) { controller.close() } })
    const request = new Request('http://localhost/import-batches/x/sources', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: stream,
      duplex: 'half',
    })
    expect(request.headers.get('content-length')).toBeNull()
    const set: { status?: unknown } = {}
    const refusal = rejectOversizedImportSourceRequest({ request, set })
    expect(set.status).toBe(411)
    expect(refusal?.error.code).toBe('AI_IMPORT_LENGTH_REQUIRED')
  })

  it('refuses an over-budget multipart upload with 413 and stores neither an R2 object nor a row', async () => {
    const form = new FormData()
    form.set('file', new File(['x'.repeat(1_200_000)], 'spec.pdf', { type: 'application/pdf' }))
    const response = await app.handle(
      new Request(`http://localhost/import-batches/${BATCH}/sources`, {
        method: 'POST',
        body: form,
        headers: { 'content-length': '16000000' },
      })
    )
    expect(response.status).toBe(413)
    expect(await sourceCount()).toBe(0)
    expect(mockWorkerEnv.MEDIA.put).not.toHaveBeenCalled()
  })

  it('bounds the multipart leg by the actual file size once the body is known', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array(6_000_001)], 'big.pdf', { type: 'application/pdf' }))
    const response = await app.handle(
      new Request(`http://localhost/import-batches/${BATCH}/sources`, {
        method: 'POST',
        body: form,
        // Declared under the pre-parse budget so the refusal below can only
        // come from the handler-side file.size ceiling (see assertions).
        headers: { 'content-length': '5000000' },
      })
    )
    const payload = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
    expect(response.status).toBe(413)
    expect(payload?.error?.code).toBe('AI_IMPORT_SOURCE_TOO_LARGE')
    // Proves the handler-side `file.size` ceiling (not a declared header) refused it:
    // the pre-parse gate reports the declared byte count instead.
    expect(payload?.error?.message).toMatch(/file is too large/i)
    expect(await sourceCount()).toBe(0)
    expect(mockWorkerEnv.MEDIA.put).not.toHaveBeenCalled()
  })

  it('bounds the text leg byte-accurately BEFORE the whole-buffer normalization runs', async () => {
    // 60 000 two-byte characters are 120 000 UTF-8 bytes: over the 100 000 ceiling,
    // even though the JS string length is under it.
    const { response, payload } = await postSource({ kind: 'text', text: 'é'.repeat(60_000) })
    expect(response.status).toBe(413)
    expect(payload?.error?.code).toBe('AI_IMPORT_SOURCE_TOO_LARGE')
    expect(payload?.error?.message).toMatch(/too large/i)
    expect(await sourceCount()).toBe(0)

    const ok = await postSource({ kind: 'text', text: 'é'.repeat(40_000) })
    expect(ok.response.status).toBe(201)
    const [row] = await db
      .select({ sizeBytes: aiImportSources.sizeBytes })
      .from(aiImportSources)
      .where(eq(aiImportSources.batchId, BATCH))
    expect(row?.sizeBytes).toBe(80_000)
  })

  it('caps sources per batch so a newest-100 window can never hide rows', async () => {
    await db
      .update(aiImportBatches)
      .set({ sourceCount: 100 })
      .where(eq(aiImportBatches.id, BATCH))

    const { response, payload } = await postSource({ kind: 'text', text: 'one more' })
    expect(response.status).toBe(400)
    expect(payload?.error?.message).toMatch(/at most 100 sources/i)
    expect(await sourceCount()).toBe(0)
  })

  it('refuses to analyze a batch whose source count exceeds the read window', async () => {
    await db.insert(aiSuggestionSets).values({
      id: 'c1b-set-1',
      batchId: BATCH,
      tenantId: TENANT,
      status: 'ready',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    await seedSource('c1b-src-1')
    await db
      .update(aiImportBatches)
      .set({ sourceCount: 101 })
      .where(eq(aiImportBatches.id, BATCH))

    const response = await app.handle(
      new Request(`http://localhost/import-batches/${BATCH}/analyze`, { method: 'POST' })
    )
    const payload = (await response.json().catch(() => null)) as {
      error?: { message?: string }
    } | null
    expect(response.status).toBe(400)
    expect(payload?.error?.message).toMatch(/analysis window/i)
    expect(payload?.error?.message).toMatch(/101/)
  })
})

describe('asset sources are tenant-checked (c1 item 5)', () => {
  it('refuses an asset id from another tenant and stores nothing', async () => {
    await seedAsset('asset-foreign', FOREIGN_TENANT)
    const { response, payload } = await postSource({
      kind: 'asset',
      existingAssetId: 'asset-foreign',
    })
    expect(response.status).toBe(400)
    expect(payload?.error?.message).toMatch(/not found in this tenant/i)
    expect(await sourceCount()).toBe(0)
  })

  it('refuses an asset id that does not exist at all', async () => {
    const { response } = await postSource({ kind: 'asset', existingAssetId: 'asset-missing' })
    expect(response.status).toBe(400)
    expect(await sourceCount()).toBe(0)
  })

  it('accepts an asset owned by the calling tenant', async () => {
    await seedAsset('asset-mine', TENANT)
    const { response } = await postSource({ kind: 'asset', existingAssetId: 'asset-mine' })
    expect(response.status).toBe(201)
    expect(await sourceCount()).toBe(1)
  })
})
