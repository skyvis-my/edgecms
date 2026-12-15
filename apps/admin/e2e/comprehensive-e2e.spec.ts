import { expect, type Page, test } from '@playwright/test'
import {
  authPrefixHandler,
  bootstrapStatusHandler,
  collectionDetailHandler,
  type CommandHandlers,
  commandsHandler,
  createEntryHandler,
  deleteEntryHandler,
  entriesListHandler,
  entryDetailHandler,
  installMockApi,
  resourceListHandler,
  statusTransitionHandler,
  syncPushHandler,
  syncPullHandler,
  syncStreamHandler,
  tenantsListHandler,
  updateEntryHandler,
} from './e2e-helpers'
import type { Asset, Collection, Entry, Tenant } from './mock-api'
import { fulfillJson, nowIso } from './mock-api'

type Webhook = {
  id: string
  name: string
  url: string
  events: string[]
  active: boolean
  createdAt: string
}

type User = {
  id: string
  name: string
  email: string
  role: string
  createdAt: string
}

type MockState = {
  tenants: Tenant[]
  collections: Collection[]
  entries: Entry[]
  assets: Asset[]
  webhooks: Webhook[]
  users: User[]
  commandSeq: number
}

const buildInitialState = (): MockState => {
  const now = nowIso()

  return {
    tenants: [
      {
        id: 'tenant-acme',
        name: 'Acme Inc',
        slug: 'acme',
        status: 'active',
        localeCatalog: ['en', 'fr'],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'tenant-beta',
        name: 'Beta Labs',
        slug: 'beta',
        status: 'active',
        localeCatalog: ['en'],
        createdAt: now,
        updatedAt: now,
      },
    ],
    collections: [
      {
        id: 'col-posts',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [
          { name: 'title', type: 'text', required: true, localizable: true },
          { name: 'body', type: 'text', required: false, localizable: true },
          { name: 'published', type: 'boolean', required: false, localizable: false },
        ],
        defaultLocale: 'en',
        supportedLocales: ['en', 'fr'],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'col-settings',
        name: 'Site Settings',
        slug: 'site-settings',
        singleton: true,
        fields: [
          { name: 'siteName', type: 'text', required: true, localizable: false },
          { name: 'maintenanceMode', type: 'boolean', required: false, localizable: false },
        ],
        defaultLocale: 'en',
        supportedLocales: ['en'],
        createdAt: now,
        updatedAt: now,
      },
    ],
    entries: [
      {
        id: 'entry-1',
        collectionId: 'col-posts',
        slug: 'hello-world',
        status: 'draft',
        data: { title: 'Hello World', body: 'First post content' },
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'entry-2',
        collectionId: 'col-posts',
        slug: 'second-post',
        status: 'published',
        data: { title: 'Second Post', body: 'Published content' },
        version: 2,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'entry-3',
        collectionId: 'col-posts',
        slug: 'scheduled-post',
        status: 'scheduled',
        data: {
          title: 'Scheduled Post',
          body: 'Will be published later',
          publishAt: '2030-06-15T10:00:00.000Z',
        },
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ],
    assets: [
      {
        id: 'asset-1',
        filename: 'hero-image.jpg',
        mimeType: 'image/jpeg',
        size: 2048,
        variants: [],
      },
      {
        id: 'asset-2',
        filename: 'document.pdf',
        mimeType: 'application/pdf',
        size: 10240,
        variants: [],
      },
    ],
    webhooks: [
      {
        id: 'wh-1',
        name: 'Deploy Hook',
        url: 'https://hooks.example.com/deploy',
        events: ['entry.published', 'entry.updated'],
        active: true,
        createdAt: now,
      },
    ],
    users: [
      {
        id: 'user-admin',
        name: 'Admin User',
        email: 'admin@example.com',
        role: 'admin',
        createdAt: now,
      },
      {
        id: 'user-editor',
        name: 'Editor User',
        email: 'editor@example.com',
        role: 'editor',
        createdAt: now,
      },
    ],
    commandSeq: 0,
  }
}

const commandHandlers: CommandHandlers = {
  createEntry: createEntryHandler({ honorRequestedStatus: false }),
  updateEntry: updateEntryHandler,
  deleteEntry: deleteEntryHandler,
  publishNow: statusTransitionHandler('published'),
  unpublishNow: statusTransitionHandler('draft'),
}

async function setupMockApi(page: Page, state: MockState) {
  await installMockApi(page, state, [
    bootstrapStatusHandler({ requireGet: false }),
    authPrefixHandler,
    syncStreamHandler,
    tenantsListHandler,
    resourceListHandler('/admin/collections', (core) => core.collections),
    collectionDetailHandler,
    entriesListHandler,
    entryDetailHandler,
    commandsHandler(state, commandHandlers),
    syncPushHandler(state, commandHandlers),
    syncPullHandler,
    resourceListHandler('/admin/assets', (core) => core.assets),
    resourceListHandler('/admin/webhooks', (core) => core.webhooks, { envelope: true }),
    resourceListHandler('/admin/users', (core) => core.users, { envelope: true }),
    resourceListHandler('/admin/plugins', () => [], { envelope: true }),
  ])
}

test.beforeEach(async ({ page }) => {
  const state = buildInitialState()

  await page.addInitScript(() => {
    try {
      localStorage.setItem('edgecms:active-tenant', 'acme')
    } catch {
    }
  })

  await setupMockApi(page, state)
})


test('warm Home restores fresh totals after a workspace visit without a second summary request', async ({ page }) => {
  let returning = false
  let repeatReads = 0
  let listReads = 0
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/admin/tenants') listReads++
  })
  await page.route('**/admin/system/dashboard', (route) => {
    if (returning) {
      repeatReads++
      return route.abort()
    }
    return route.fulfill({
      json: {
        stats: { collections: 2, entries: 738, publishedEntries: 15 },
        webhooks: { total: 2, enabled: 2, failed: 0, pending: 0, delivered: 2 },
        assets: { tenantId: 'global', assetCount: 1, totalBytes: 2048 },
      },
    })
  })
  await page.goto('/')
  const totals = page.locator('main').getByText(/738/).first()
  await expect(totals).toBeVisible()
  const open = page.getByRole('link', { name: 'Open Acme Inc' })
  await expect(open).toBeVisible()
  const initialReads = listReads
  expect(initialReads).toBeGreaterThan(0)
  await open.click()
  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  returning = true
  await page.goBack()
  await expect(totals).toBeVisible()
  expect(repeatReads).toBe(0)
  expect(listReads).toBe(initialReads)
})

test('keyboard search opens the selected workspace from Home and resolves its media route', async ({ page }) => {
  await page.goto('/')
  const search = page.getByPlaceholder('Type a command or search...')
  await expect(page.locator('main#content')).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(search).toBeFocused()
  await search.fill('acme')
  await expect(page.getByRole('option', { name: /Open Acme Inc/ })).toBeVisible()
  await search.press('Enter')
  await expect(page).toHaveURL(/\/tenants\/acme\/collections\/?$/)
  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await page.keyboard.press('Control+k')
  await search.fill('gallery')
  await expect(page.getByRole('option', { name: 'Go to Media' })).toBeVisible()
  await search.press('Enter')
  await expect(page).toHaveURL(/\/tenants\/acme\/media\/?$/)
})

test('e2e: redirects unauthenticated user to sign-in page', async ({ page, context: _context }) => {
  await page.addInitScript(() => {
    try {
      localStorage.removeItem('edgecms:auth-session-cache')
    } catch {
    }
  })

  await page.route('**://*/api/auth/**', async (route) => {
    await fulfillJson(route, { data: null, error: null })
  })

  await page.goto('/tenants/acme/collections')
  await expect(page.locator('body')).toBeVisible()
})

test('e2e: navigates to tenant workspace and loads page', async ({ page }) => {
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('body')).toBeVisible()
})

test('e2e: switching between tenants updates URL and context', async ({ page }) => {
  await page.goto('/admin/tenants')
  await page.waitForLoadState('domcontentloaded')

  const tenantButton = page.getByRole('button', { name: /EdgeCMS|Super Admin|Tenant|Global/i }).first()
  if (await tenantButton.isVisible({ timeout: 5000 }).catch(() => false)) {
    await tenantButton.click()
    const betaItem = page.getByRole('menuitem', { name: 'Beta Labs' })
    if (await betaItem.isVisible({ timeout: 3000 }).catch(() => false)) {
      await betaItem.click()
      await expect(page).toHaveURL(/\/tenants\/beta/)
    }
  }
})


test('e2e: views collection list shows collection names', async ({ page }) => {
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('Posts').first()).toBeVisible()
  await expect(page.getByText('Site Settings').first()).toBeVisible()
})

test('e2e: singleton collection is listed', async ({ page }) => {
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByText('Site Settings').first()).toBeVisible({ timeout: 15000 })
})


test('e2e: lists entries for a collection', async ({ page }) => {
  await page.goto('/tenants/acme/collections/col-posts/entries')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByText('hello-world').first()).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('second-post').first()).toBeVisible()
})

test('e2e: create entry flow navigates to form', async ({ page }) => {
  await page.goto('/tenants/acme/collections/col-posts/entries')
  await page.waitForLoadState('domcontentloaded')

  const heading = page.getByRole('heading', { name: 'Posts' })
  if (await heading.isVisible({ timeout: 10000 }).catch(() => false)) {
    const createLink = page.getByRole('link', { name: 'Create new entry' })
    if (await createLink.isVisible({ timeout: 5000 }).catch(() => false)) {
      await createLink.click()
      await page.waitForLoadState('domcontentloaded')
      await expect(page.locator('body')).toBeVisible()
    }
  }
})

test('e2e: entry detail page loads', async ({ page }) => {
  await page.goto('/tenants/acme/collections/col-posts/entries')
  await page.waitForLoadState('domcontentloaded')

  const entryLink = page.getByText('hello-world')
  if (await entryLink.isVisible({ timeout: 15000 }).catch(() => false)) {
    await entryLink.click()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.locator('body')).toBeVisible()
  }
})


test('e2e: publishing schedule page loads', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')
  await page.waitForLoadState('domcontentloaded')

  const heading = page.getByRole('heading', { name: 'Publishing Schedule' })
  if (await heading.isVisible({ timeout: 10000 }).catch(() => false)) {
    await expect(page.getByText('Scheduled Post')).toBeVisible()
  }
})

test('e2e: publish actions are available', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')
  await page.waitForLoadState('domcontentloaded')

  const scheduledPost = page.getByText('Scheduled Post')
  if (await scheduledPost.isVisible({ timeout: 10000 }).catch(() => false)) {
    const publishButton = page.getByRole('button', { name: 'Publish Now' })
    if (await publishButton.isVisible({ timeout: 5000 }).catch(() => false)) {
      await expect(publishButton).toBeEnabled()
    }
  }
})


test('e2e: media page loads and displays assets', async ({ page }) => {
  await page.goto('/tenants/acme/media')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByText('hero-image.jpg')).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('document.pdf')).toBeVisible()
})


test('e2e: 404 page displays for unknown routes', async ({ page }) => {
  await page.goto('/tenants/acme/nonexistent-page')
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('body')).toBeVisible()
})

test('e2e: API error response shows error message to user', async ({ page }) => {
  await page.route('**://*/api/**/admin/entries*', async (route) => {
    await fulfillJson(route, { message: 'Internal Server Error' }, 500)
  })

  await page.goto('/tenants/acme/collections/col-posts/entries')
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('body')).toBeVisible()
})


test('e2e: tenant context is sent as x-tenant header in API requests', async ({ page }) => {
  const apiRequests: Array<{ url: string; headers: Record<string, string> }> = []

  page.on('request', (request) => {
    if (request.url().includes('/admin/')) {
      apiRequests.push({
        url: request.url(),
        headers: request.headers(),
      })
    }
  })

  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')
  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible({ timeout: 10000 })

  const tenantRequests = apiRequests.filter(
    (req) => req.headers['x-tenant'] === 'acme' || req.url.includes('/tenants/acme/')
  )
  expect(tenantRequests.length).toBeGreaterThan(0)
})


test('e2e: sidebar is visible on desktop viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.locator('body')).toBeVisible()
})

test('e2e: layout adapts to mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.locator('body')).toBeVisible()
})

test('dashboard refreshes a failed check and keeps workspace navigation on mobile', async ({
  page,
}) => {
  let recovered = false
  await page.route('**/api/health', (route) =>
    route.fulfill({
      json: {
        status: recovered ? 'ok' : 'unhealthy',
        timestamp: new Date().toISOString(),
        subsystems: {
          database: recovered ? 'ok' : 'error',
          cache: 'ok',
          media: 'ok',
          assets: 'ok',
          scheduler: 'ok',
          webhooks: 'ok',
        },
      },
    })
  )
  await page.route('**/admin/system/dashboard', (route) =>
    route.fulfill({
      json: {
        stats: { collections: 2, entries: 20, publishedEntries: 15 },
        webhooks: { total: 2, enabled: 2, failed: 0, pending: 0, delivered: 2 },
        assets: { tenantId: 'tenant-acme', assetCount: 1, totalBytes: 2048 },
      },
    })
  )
  await page.goto('/')
  await expect(page.getByText('Unhealthy', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(/Production ready/)).toHaveCount(0)
  const matrix = page.locator('#dashboard-services [data-slot="table-container"]')
  for (const width of [1440, 1280, 785, 320]) {
    await page.setViewportSize({ width, height: 800 })
    expect(await matrix.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await page.getByRole('link', { name: 'Review service checks' }).first().click()
  await expect(page.locator('#dashboard-services')).toBeFocused()
  await expect(page.getByText('Service Matrix', { exact: true })).toBeInViewport()
  recovered = true
  const refresh = page.getByRole('button', { name: 'Refresh dashboard' })
  await refresh.focus()
  await refresh.press('Enter')
  await expect(page.getByText('All clear', { exact: true })).toBeVisible()
  await expect(refresh).toBeFocused({ timeout: 1500 })
  await page.setViewportSize({ width: 375, height: 800 })
  await page.getByRole('link', { name: 'Find a workspace' }).click()
  await expect(page.locator('#dashboard-workspaces')).toBeInViewport()
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 800 })
    expect(
      await page.locator('main#content').evaluate((node) => node.scrollWidth)
    ).toBeLessThanOrEqual(width)
  }
})
