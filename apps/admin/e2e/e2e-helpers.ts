import fs from 'node:fs'
import path from 'node:path'
import { expect, type Page, type Request, type Route } from '@playwright/test'
import type { Asset, Collection, Entry, Tenant } from './mock-api'
import { SESSION_CACHE, fulfillJson, nowIso, parseCommandPayload } from './mock-api'

export type MockStateCore = {
  tenants: Tenant[]
  collections: Collection[]
  entries: Entry[]
  assets: Asset[]
  commandSeq: number
}

export type AdminResourceState = MockStateCore & {
  webhooks: unknown[]
  users: unknown[]
}

export type MockApiOptions = {
  /** Also match a bare `/api<suffix>` path. comprehensive-e2e omits this clause. */
  matchBareApiPath?: boolean
}

export function routeMatches(pathname: string, suffix: string, options: MockApiOptions = {}): boolean {
  if (pathname === suffix || pathname.endsWith(`/tenants/acme${suffix}`)) return true
  return options.matchBareApiPath === true && pathname === `/api${suffix}`
}

export type MockRouteContext = {
  route: Route
  request: Request
  method: string
  pathname: string
  searchParams: URLSearchParams
  state: AdminResourceState
  matches: (suffix: string) => boolean
}

export type MockRouteHandler = (ctx: MockRouteContext) => Promise<boolean>

const ADMIN_TENANT_DETAIL_RE = /^\/api\/(?:tenants\/[^/]+\/)?admin\/tenants\/[^/]+$/
const ADMIN_COLLECTION_DETAIL_RE = /\/api\/(?:tenants\/[^/]+\/)?admin\/collections\/[^/]+$/
const ADMIN_ENTRY_DETAIL_RE = /\/api\/(?:tenants\/[^/]+\/)?admin\/entries\/[^/]+$/
const ADMIN_ASSET_DETAIL_RE = /\/api\/(?:tenants\/[^/]+\/)?admin\/assets\/[^/]+$/
const PUBLIC_ENTRY_RE = /\/api\/(?:tenants\/[^/]+\/)?public\/[^/]+\/[^/]+$/
const SESSION_PATHS = ['/api/auth/get-session', '/api/auth/session']

const lastSegment = (pathname: string) => pathname.split('/').pop() ?? ''

export async function installMockApi(
  page: Page,
  state: AdminResourceState,
  handlers: MockRouteHandler[],
  options: MockApiOptions = {},
): Promise<void> {
  await page.route('**://*/api/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const ctx: MockRouteContext = {
      route,
      request,
      method: request.method(),
      pathname: url.pathname,
      searchParams: url.searchParams,
      state,
      matches: (suffix) => routeMatches(url.pathname, suffix, options),
    }
    for (const handler of handlers) {
      if (await handler(ctx)) return
    }
    await fulfillJson(route, {})
  })
}

export function bootstrapStatusHandler(options: { requireGet: boolean }): MockRouteHandler {
  return async ({ route, method, pathname }) => {
    if (pathname !== '/api/bootstrap/status') return false
    if (options.requireGet && method !== 'GET') return false
    await fulfillJson(route, { needsOnboarding: false, userCount: 1 })
    return true
  }
}

export const authPrefixHandler: MockRouteHandler = async ({ route, pathname }) => {
  if (!pathname.startsWith('/api/auth/')) return false
  await fulfillJson(route, SESSION_CACHE)
  return true
}

export const authSessionHandler: MockRouteHandler = async ({ route, method, pathname }) => {
  if (!pathname.startsWith('/api/auth/')) return false
  if (method === 'GET' && SESSION_PATHS.includes(pathname)) {
    await fulfillJson(route, SESSION_CACHE)
    return true
  }
  await fulfillJson(route, { data: SESSION_CACHE, error: null })
  return true
}

export const syncStreamHandler: MockRouteHandler = async ({ route, matches }) => {
  if (!matches('/admin/sync/stream')) return false
  await route.fulfill({
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
    body: 'event: connected\ndata: ok\n\n',
  })
  return true
}

export const tenantsListHandler: MockRouteHandler = async ({ route, method, pathname, state }) => {
  if (method !== 'GET' || pathname !== '/api/admin/tenants') return false
  await fulfillJson(route, state.tenants)
  return true
}

export const tenantDetailHandler: MockRouteHandler = async ({ route, method, pathname, state }) => {
  if (method !== 'GET' || !ADMIN_TENANT_DETAIL_RE.test(pathname)) return false
  const tenantSlug = lastSegment(pathname)
  const tenant = state.tenants.find((candidate) => candidate.slug === tenantSlug)
  const payload = tenant
    ? {
        ...tenant,
        users: [
          {
            id: 'tenant-user-editor',
            email: 'editor@example.com',
            name: 'Editor User',
            role: 'admin',
          },
        ],
      }
    : null
  await fulfillJson(route, payload, tenant ? 200 : 404)
  return true
}

export function resourceListHandler(
  suffix: string,
  pick: (state: AdminResourceState) => unknown,
  options: { envelope?: boolean } = {},
): MockRouteHandler {
  return async ({ route, method, state, matches }) => {
    if (method !== 'GET' || !matches(suffix)) return false
    const payload = pick(state)
    await fulfillJson(route, options.envelope ? { success: true, data: payload } : payload)
    return true
  }
}

export const collectionDetailHandler: MockRouteHandler = async ({ route, method, pathname, state }) => {
  if (method !== 'GET' || !ADMIN_COLLECTION_DETAIL_RE.test(pathname)) return false
  const identifier = lastSegment(pathname)
  const collection = state.collections.find(
    (candidate) => candidate.id === identifier || candidate.slug === identifier,
  )
  await fulfillJson(route, collection ?? null, collection ? 200 : 404)
  return true
}

export const entryDetailHandler: MockRouteHandler = async ({ route, method, pathname, state }) => {
  if (method !== 'GET' || !ADMIN_ENTRY_DETAIL_RE.test(pathname)) return false
  const entryId = lastSegment(pathname)
  const entry = state.entries.find((candidate) => candidate.id === entryId || candidate.slug === entryId)
  await fulfillJson(route, entry ?? null, entry ? 200 : 404)
  return true
}

export const entriesListHandler: MockRouteHandler = async ({ route, method, searchParams, state, matches }) => {
  if (method !== 'GET' || !matches('/admin/entries')) return false
  const collectionId = searchParams.get('collectionId')
  const status = searchParams.get('status')
  const pageNum = Number(searchParams.get('page') ?? '1')
  const perPage = Number(searchParams.get('perPage') ?? '20')

  let filtered = [...state.entries]
  if (collectionId) {
    const matched = state.collections.find(
      (candidate) => candidate.id === collectionId || candidate.slug === collectionId,
    )
    filtered = matched ? filtered.filter((entry) => entry.collectionId === matched.id) : []
  }
  if (status) filtered = filtered.filter((entry) => entry.status === status)

  const start = (pageNum - 1) * perPage
  await fulfillJson(route, {
    data: filtered.slice(start, start + perPage),
    meta: {
      pagination: {
        total: filtered.length,
        page: pageNum,
        perPage,
        hasMore: start + perPage < filtered.length,
      },
    },
  })
  return true
}

export const syncPullHandler: MockRouteHandler = async ({ route, method, searchParams, matches }) => {
  if (method !== 'GET' || !matches('/admin/sync/pull')) return false
  const cursor = Number(searchParams.get('cursor') ?? '0')
  await fulfillJson(route, { changes: [], cursor, hasMore: false })
  return true
}

export const assetsDeleteHandler: MockRouteHandler = async ({ route, method, request, state, matches }) => {
  if (method !== 'POST' || !matches('/admin/assets/delete')) return false
  const body = request.postDataJSON() as { ids?: string[] }
  const ids = Array.isArray(body?.ids) ? body.ids : []
  state.assets = state.assets.filter((asset) => !ids.includes(asset.id))
  await fulfillJson(route, { deletedIds: ids })
  return true
}

export const assetRenameHandler: MockRouteHandler = async ({ route, method, request, pathname, state }) => {
  if (method !== 'PUT' || !ADMIN_ASSET_DETAIL_RE.test(pathname)) return false
  const assetId = lastSegment(pathname)
  const body = request.postDataJSON() as { filename?: string }
  const asset = state.assets.find((candidate) => candidate.id === assetId)
  if (!asset) {
    await fulfillJson(route, { message: 'Not found' }, 404)
    return true
  }
  asset.filename = body?.filename ?? asset.filename
  await fulfillJson(route, asset)
  return true
}

export const assetUploadHandler: MockRouteHandler = async ({ route, method, request, state, matches }) => {
  if (method !== 'POST' || !matches('/admin/assets/upload')) return false
  const body = request.postDataJSON() as { filename?: string; mimeType?: string }
  const assetId = `asset-${state.assets.length + 1}`
  const newAsset: Asset = {
    id: assetId,
    filename: body?.filename ?? `${assetId}.bin`,
    mimeType: body?.mimeType ?? 'application/octet-stream',
    size: 512,
    variants: [],
  }
  state.assets.unshift(newAsset)
  await fulfillJson(route, newAsset)
  return true
}

function findPublishedEntry(state: AdminResourceState, collectionSlug: string, entrySlug: string) {
  const collection = state.collections.find((candidate) => candidate.slug === collectionSlug)
  const entry = collection
    ? state.entries.find(
        (candidate) =>
          candidate.collectionId === collection.id &&
          candidate.slug === entrySlug &&
          candidate.status === 'published',
      )
    : undefined
  return { collection, entry }
}

export const publicEntryHandler: MockRouteHandler = async ({ route, method, pathname, state }) => {
  if (method !== 'GET' || !PUBLIC_ENTRY_RE.test(pathname)) return false
  const [, collectionSlug, entrySlug] =
    pathname.match(/\/public\/([^/]+)\/([^/]+)$/)?.map(decodeURIComponent) ?? []
  const { collection, entry } = findPublishedEntry(state, collectionSlug, entrySlug)
  await fulfillJson(
    route,
    entry
      ? { id: entry.id, slug: entry.slug, collection: collection?.slug, data: entry.data }
      : { error: 'Not found' },
    entry ? 200 : 404,
  )
  return true
}

const payloadRecord = (data: unknown): Record<string, unknown> =>
  typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}

const requestedStatus = (payload: Record<string, unknown>): Entry['status'] => {
  if (payload.status === 'scheduled' || payload.status === 'published' || payload.status === 'archived') {
    return payload.status
  }
  return 'draft'
}

function patchEntries(state: MockStateCore, entryId: string, patch: (entry: Entry) => Entry): Entry | null {
  state.entries = state.entries.map((entry) => (entry.id === entryId ? patch(entry) : entry))
  return state.entries.find((entry) => entry.id === entryId) ?? null
}

export type CommandHandler = (state: MockStateCore, payload: Record<string, unknown>) => Entry | null
export type CommandHandlers = Record<string, CommandHandler>

export function createEntryHandler(options: { honorRequestedStatus: boolean }): CommandHandler {
  return (state, payload) => {
    const now = nowIso()
    const entryId = `entry-${state.entries.length + 1}`
    const entry: Entry = {
      id: entryId,
      collectionId: String(payload.collectionId ?? 'col-posts'),
      slug: String(payload.slug ?? `entry-${entryId}`),
      status: options.honorRequestedStatus ? requestedStatus(payload) : 'draft',
      data: payloadRecord(payload.data),
      version: 1,
      createdAt: now,
      updatedAt: now,
    }
    state.entries.unshift(entry)
    return entry
  }
}

export const updateEntryHandler: CommandHandler = (state, payload) =>
  patchEntries(state, String(payload.entryId ?? ''), (entry) => ({
    ...entry,
    data: { ...entry.data, ...payloadRecord(payload.data) },
    version: entry.version + 1,
    updatedAt: nowIso(),
  }))

export const deleteEntryHandler: CommandHandler = (state, payload) => {
  const entryId = String(payload.entryId ?? '')
  state.entries = state.entries.filter((entry) => entry.id !== entryId)
  return null
}

export const schedulePublishHandler: CommandHandler = (state, payload) => {
  const publishAt = typeof payload.publishAt === 'string' ? payload.publishAt : nowIso()
  return patchEntries(state, String(payload.entryId ?? ''), (entry) => ({
    ...entry,
    status: 'scheduled',
    data: { ...entry.data, publishAt },
    updatedAt: nowIso(),
    version: entry.version + 1,
  }))
}

export const statusTransitionHandler =
  (status: Entry['status']): CommandHandler =>
  (state, payload) =>
    patchEntries(state, String(payload.entryId ?? ''), (entry) => ({
      ...entry,
      status,
      updatedAt: nowIso(),
      version: entry.version + 1,
    }))

export function applyCommand(
  state: MockStateCore,
  rawEnvelope: unknown,
  handlers: CommandHandlers,
): Entry | null {
  const { type, payload } = parseCommandPayload(rawEnvelope)
  if (!type || !payload) return null
  return handlers[type]?.(state, payload) ?? null
}

export function commandsHandler(state: MockStateCore, handlers: CommandHandlers): MockRouteHandler {
  return async ({ route, method, request, matches }) => {
    if (method !== 'POST' || !matches('/admin/commands')) return false
    const body = request.postDataJSON()
    const resultData = applyCommand(state, body, handlers)
    state.commandSeq += 1
    const { type } = parseCommandPayload(body)
    await fulfillJson(route, {
      commandId: `cmd-${state.commandSeq}`,
      type: type ?? 'unknown',
      status: 'success',
      data: resultData ?? undefined,
      executedAt: nowIso(),
    })
    return true
  }
}

export function syncPushHandler(state: MockStateCore, handlers: CommandHandlers): MockRouteHandler {
  return async ({ route, method, request, matches }) => {
    if (method !== 'POST' || !matches('/admin/sync/push')) return false
    const body = request.postDataJSON() as { commands?: unknown[] }
    const commands = Array.isArray(body?.commands) ? body.commands : []
    for (const command of commands) applyCommand(state, command, handlers)
    await fulfillJson(route, {
      results: commands.map((_command, index) => ({ index, status: 'success' })),
    })
    return true
  }
}

export const SNAPSHOT_DIR = path.resolve(process.cwd(), '.playwright/visual-snapshots')

export function ensureSnapshotDir(): void {
  if (!fs.existsSync(SNAPSHOT_DIR)) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true })
  }
}

export async function captureSnapshot(page: Page, filename: string): Promise<void> {
  const screenshotPath = path.join(SNAPSHOT_DIR, filename)
  await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' })
  expect(fs.existsSync(screenshotPath)).toBe(true)
  expect(fs.statSync(screenshotPath).size).toBeGreaterThan(1000)
}
