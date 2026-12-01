/**
 * ROUND 5 ROOT / Q9 — `?sort=` and `?populate=` were the only public query strings
 * with no bound at any layer.
 *
 * `sort` is not a filter, so none of MAX_FILTERS / MAX_IN_VALUES / MAX_VALUE_LEN
 * applied to it: the loop in `parsePublicFilters` accepted every comma-separated term
 * it was handed, and each `data.*` term becomes a `json_extract(...)` ORDER BY clause
 * (`buildSortClause`) that forces a temp-btree scan over the JSON blob — one D1
 * statement, N scans, N chosen by the caller. `DATA_FIELD_REGEX` constrains the shape
 * of a path but never its length, so a 200 KB field name also passed the allowlist,
 * and `public.service.ts:608` joins the rejection messages straight into the 400 body
 * while quoting the field name — an unbounded name is therefore response amplification
 * on top of query cost.
 *
 * `populate` was already bounded where it matters (POPULATE_NAME_REGEX caps each name
 * at MAX_VALUE_LEN and the effective list is intersected with the relations the
 * collection declares), so nothing here pretends to add a cardinality guard. Its new
 * ceiling is only about parse work: the raw string is split and regex-tested term by
 * term before any of that logic runs.
 *
 * Route-level cases use the d2 harness shape — real controller, mocked service —
 * because the load-bearing assertion is that the bound fires BEFORE the service call.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import {
  MAX_SORT_FIELDS,
  MAX_VALUE_LEN,
  parsePublicFilters,
} from '@/public/query-filter'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockR2 = { get: vi.fn() } as unknown as R2Bucket
const mockWorkerEnv: Record<string, unknown> = {
  DB: mockDb,
  CACHE: mockKv,
  MEDIA: mockR2,
  PREVIEW_SECRET: 'test-preview-secret',
}

vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive: () => ({ user: { id: 'u1', role: 'editor' }, session: { role: 'editor' } }),
    },
  }),
}))
vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: mockWorkerEnv,
    tenantCtx: undefined,
    db: mockDb,
    kv: mockKv,
    r2: mockR2,
  })),
}))

const assetsService = { getPublicVariant: vi.fn(), resolvePublicVariant: vi.fn() }
vi.mock('@/assets/assets.service', () => ({
  assetsService,
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
}))

const publicService = {
  getCollectionList: vi.fn(),
  getCollectionEntry: vi.fn(),
  getSingletonEntry: vi.fn(),
  getAssetVariant: vi.fn(),
}
vi.mock('@/public/public.service', () => ({ publicService }))

const previewToken = {
  generatePreviewToken: vi.fn(),
  verifyPreviewToken: vi.fn(),
  // Pass-through projection (see d2-route-bounds.test.ts): this file pins route
  // bounds, and a bare vi.fn() would be blanked by clearAllMocks().
  toPreviewTokenClaims: (payload: Record<string, unknown>) => ({ ...payload }),
}
vi.mock('@/public/preview-token', () => previewToken)

const { publicController, PUBLIC_SORT_MAX_LENGTH, PUBLIC_POPULATE_MAX_LENGTH } = await import(
  `../../public/public.controller?bypass=${Date.now()}`
)

const app = new Elysia().use(publicController)

function get(path: string) {
  return app.handle(new Request(`http://localhost${path}`))
}

function sortFields(count: number, nameLen = 5) {
  return Array.from({ length: count }, () => `data.${'f'.repeat(nameLen)}`).join(',')
}

describe('parsePublicFilters: sort term bounds', () => {
  it('caps the number of accepted sort fields at MAX_SORT_FIELDS', () => {
    const { sort, errors } = parsePublicFilters({ sort: sortFields(MAX_SORT_FIELDS + 40) })

    expect(sort).toHaveLength(MAX_SORT_FIELDS)
    expect(errors).toContain(`Too many sort fields. Max: ${MAX_SORT_FIELDS}`)
  })

  it('rejects an over-long field name without echoing it back', () => {
    const long = `data.${'x'.repeat(MAX_VALUE_LEN * 20)}`
    const { sort, errors } = parsePublicFilters({ sort: long })
    const joined = errors.join('; ')

    expect(sort).toHaveLength(0)
    expect(joined).toContain('Sort field is too long')
    // The rejection body is the amplification vector: never quote attacker text
    // that has not already been length-capped.
    expect(joined).not.toContain('xxxxxx')
  })

  it('still accepts a normal multi-field sort, including a custom data path', () => {
    const { sort, errors } = parsePublicFilters({ sort: 'data.price,-createdAt,slug' })

    expect(errors).toEqual([])
    expect(sort).toEqual([
      { field: 'data.price', order: 'asc' },
      { field: 'createdAt', order: 'desc' },
      { field: 'slug', order: 'asc' },
    ])
  })

  it('still reports an unknown short field as not sortable', () => {
    const { sort, errors } = parsePublicFilters({ sort: 'notAField' })

    expect(sort).toHaveLength(0)
    expect(errors[0]).toContain('"notAField" is not sortable')
  })

  it('counts a capped list of valid fields, not the raw comma count', () => {
    // Empty segments must not consume budget, so `a,,,b` still parses both ways.
    const { sort } = parsePublicFilters({ sort: `,,,${sortFields(MAX_SORT_FIELDS)},,` })
    expect(sort).toHaveLength(MAX_SORT_FIELDS)
  })
})

describe('public route bounds for sort and populate (real controller)', () => {
  /** The controller destructures `result.data.cache` on the hit path, so a bare
   *  `{ data: {} }` double 500s — complete shape, not a weaker assertion. */
  const served = {
    success: true as const,
    data: {
      payload: { entries: [] },
      cache: {
        cacheTag: 'collection:posts',
        browserTTL: 60,
        cdnTTL: 120,
        debugHeaders: false,
        noStore: false,
      },
    },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    publicService.getCollectionList.mockResolvedValue(served)
    publicService.getCollectionEntry.mockResolvedValue(served)
  })

  it('rejects an over-long sort at the schema, before the service is called', async () => {
    const response = await get(`/api/public/posts?sort=${'a'.repeat(PUBLIC_SORT_MAX_LENGTH + 1)}`)

    expect(response.status).toBe(422)
    expect(publicService.getCollectionList).not.toHaveBeenCalled()
  })

  it('rejects an over-long populate at the schema, before the service is called', async () => {
    const response = await get(
      `/api/public/posts/e1?populate=${'a'.repeat(PUBLIC_POPULATE_MAX_LENGTH + 1)}`
    )

    expect(response.status).toBe(422)
    expect(publicService.getCollectionEntry).not.toHaveBeenCalled()
  })

  it('serves an ordinary sort and forwards the parsed terms to the service', async () => {
    const response = await get('/api/public/posts?sort=data.price,-createdAt')

    expect(response.status).toBe(200)
    expect(publicService.getCollectionList).toHaveBeenCalledTimes(1)
    expect(publicService.getCollectionList.mock.calls[0]?.[0]).toMatchObject({
      sort: [
        { field: 'data.price', order: 'asc' },
        { field: 'createdAt', order: 'desc' },
      ],
    })
  })

  it('serves exactly MAX_SORT_FIELDS terms and rejects one more', async () => {
    const atCap = await get(`/api/public/posts?sort=${sortFields(MAX_SORT_FIELDS, 3)}`)
    expect(atCap.status).toBe(200)

    const overCap = await get(`/api/public/posts?sort=${sortFields(MAX_SORT_FIELDS + 1, 3)}`)
    expect(overCap.status).toBe(400)
    const body = await overCap.json()
    expect(JSON.stringify(body)).toContain('Too many sort fields')
    // The 400 is produced in the controller, so the D1 read never happens.
    expect(publicService.getCollectionList).toHaveBeenCalledTimes(1)
  })

  it('does not reflect an unbounded field name into the 400 body', async () => {
    const long = `data.${'x'.repeat(400)}`
    const response = await get(`/api/public/posts?sort=${long}`)
    const body = await response.text()

    expect(response.status).toBe(400)
    expect(body).toContain('is too long')
    expect(body).not.toContain('xxxxxxxxxxxx')
    expect(body.length).toBeLessThan(1024)
  })
})
