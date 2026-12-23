import { expect, type Page, test } from '@playwright/test'
import {
  assetRenameHandler,
  assetsDeleteHandler,
  assetUploadHandler,
  authSessionHandler,
  bootstrapStatusHandler,
  collectionDetailHandler,
  type CommandHandlers,
  commandsHandler,
  createEntryHandler,
  deleteEntryHandler,
  updateEntryHandler,
  entriesListHandler,
  entryDetailHandler,
  installMockApi,
  publicEntryHandler,
  resourceListHandler,
  statusTransitionHandler,
  syncPushHandler,
  syncPullHandler,
  syncStreamHandler,
  tenantDetailHandler,
  tenantsListHandler,
} from './e2e-helpers'
import type { Asset, Collection, Entry, Tenant } from './mock-api'
import { SESSION_CACHE, nowIso } from './mock-api'
import { installSmokeGuards } from './smoke-guards'

installSmokeGuards()

type Webhook = {
  id: string
  url: string
  events: string[]
  headers: Record<string, string>
  secret: string
  retryConfig: {
    maxRetries: number
    timeout: number
  }
  status: 'enabled' | 'disabled'
  createdAt: string
  updatedAt: string
  lastDeliveryStatus?: string
}

type User = {
  id: string
  firstName: string
  lastName: string
  username: string
  email: string
  phoneNumber: string
  status: 'active' | 'inactive' | 'invited' | 'suspended'
  role: 'superadmin' | 'admin' | 'editor' | 'viewer'
  createdAt: string
  updatedAt: string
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

function isIndexedDbSecurityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('SecurityError') &&
    message.includes('Indexed Database API is denied')
  )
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
        localeCatalog: ['en'],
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
          {
            name: 'title',
            type: 'text',
            required: true,
            localizable: false,
          },
        ],
        defaultLocale: 'en',
        supportedLocales: ['en'],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'col-settings',
        name: 'Site Settings',
        slug: 'site-settings',
        singleton: true,
        fields: [
          {
            name: 'siteName',
            type: 'text',
            required: true,
            localizable: false,
          },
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
        data: { title: 'Hello World' },
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'entry-2',
        collectionId: 'col-posts',
        slug: 'launch-post',
        status: 'scheduled',
        data: {
          title: 'Launch Post',
          publishAt: '2030-01-01T10:00:00.000Z',
        },
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
    ],
    assets: [
      {
        id: 'asset-1',
        filename: 'cover-image.jpg',
        mimeType: 'image/jpeg',
        size: 1024,
        variants: [],
      },
      {
        id: 'asset-2',
        filename: 'docs/brand-guidelines.pdf',
        mimeType: 'application/pdf',
        size: 2048,
        variants: [],
      },
    ],
    webhooks: [
      {
        id: 'webhook-1',
        url: 'https://example.com/edgecms-webhook',
        events: ['entry.created', 'entry.published'],
        headers: {},
        secret: 'test-secret',
        retryConfig: { maxRetries: 3, timeout: 5000 },
        status: 'enabled',
        createdAt: now,
        updatedAt: now,
        lastDeliveryStatus: 'delivered',
      },
    ],
    users: [
      {
        id: 'user-editor',
        firstName: 'Editor',
        lastName: 'User',
        username: 'editor_user',
        email: 'editor@example.com',
        phoneNumber: '+10000000000',
        status: 'active',
        role: 'editor',
        createdAt: now,
        updatedAt: now,
      },
    ],
    commandSeq: 0,
  }
}

const commandHandlers: CommandHandlers = {
  createEntry: createEntryHandler({ honorRequestedStatus: true }),
  deleteEntry: deleteEntryHandler,
  updateEntry: updateEntryHandler,
  publishNow: statusTransitionHandler('published'),
  cancelSchedule: statusTransitionHandler('draft'),
}

async function setupMockApi(page: Page, state: MockState) {
  await installMockApi(
    page,
    state,
    [
      bootstrapStatusHandler({ requireGet: true }),
      authSessionHandler,
      syncStreamHandler,
      tenantsListHandler,
      tenantDetailHandler,
      resourceListHandler('/admin/collections', (core) => core.collections),
      collectionDetailHandler,
      entriesListHandler,
      entryDetailHandler,
      commandsHandler(state, commandHandlers),
      syncPushHandler(state, commandHandlers),
      syncPullHandler,
      resourceListHandler('/admin/assets', (core) => core.assets),
      publicEntryHandler,
      resourceListHandler('/admin/webhooks', (core) => core.webhooks),
      resourceListHandler('/admin/users', (core) => core.users),
      assetsDeleteHandler,
      assetRenameHandler,
      assetUploadHandler,
    ],
    { matchBareApiPath: true },
  )
}

test.beforeEach(async ({ page }) => {
  const state = buildInitialState()

  await page.addInitScript((session) => {
    try {
      localStorage.setItem('edgecms:auth-session-cache', JSON.stringify(session))
      localStorage.setItem('edgecms:active-tenant', 'acme')
    } catch {
    }
  }, SESSION_CACHE)

  await setupMockApi(page, state)
})

test('smoke: tenant switch updates route to tenant workspace', async ({ page }) => {
  await page.goto('/admin/tenants')

  await page
    .getByRole('button', { name: /EdgeCMS|Super Admin|Tenant|Global/i })
    .first()
    .click()
  await page.getByRole('menuitem', { name: 'Acme Inc' }).click()

  await expect(page).toHaveURL(/\/tenants\/acme\/collections/)
})

test('smoke: collection workspace shows list and singleton definitions', async ({ page }) => {
  await page.goto('/tenants/acme/collections')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await expect(page.getByText('Posts').first()).toBeVisible()
  await expect(page.getByText('Site Settings').first()).toBeVisible()
})

test('smoke: entries CRUD flow (create + delete)', async ({ page }) => {
  await page.goto('/tenants/acme/collections/col-posts/entries')

  await expect(page.getByRole('heading', { name: 'Posts' })).toBeVisible()
  await page.getByRole('link', { name: 'New entry' }).click()

  await page.getByRole('textbox', { name: /^title/i }).fill('Smoke Entry')
  await page.getByText('Entry details', { exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Slug' })).toHaveValue('smoke-entry')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page).toHaveURL(/\/entries\/entry-3\/?$/)
  const title = page.getByRole('textbox', { name: /^title/i })
  await expect(title).toHaveValue('Smoke Entry')
  await title.fill('Smoke Entry revised')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Entry updated successfully')).toBeVisible()
  await expect(page.getByText('Unsaved', { exact: true })).toHaveCount(0)
  await page.getByRole('main').getByRole('link', { name: 'Posts', exact: true }).click()

  await expect(page).toHaveURL(/\/tenants\/acme\/collections\/posts\/entries/)
  await expect(page.getByRole('link', { name: 'Smoke Entry' }).first()).toBeVisible()

  const created = page.getByRole('row').filter({ hasText: 'Smoke Entry' })
  await created.getByRole('button', { name: /Actions for/ }).press('Enter')
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).press('Enter')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()

  await expect(page.getByRole('link', { name: 'Smoke Entry' })).toHaveCount(0)
})

test('smoke: media manager lists root and nested assets', async ({ page }) => {
  await page.goto('/tenants/acme/media')

  await expect(page.getByText('cover-image.jpg').first()).toBeVisible()
  await expect(page.getByText('docs').first()).toBeVisible()
})

test('smoke: offline queue replay processes pending media task', async ({ page }) => {
  await page.goto('/tenants/acme/media')
  await expect(page).toHaveURL(/\/tenants\/acme\/media/)
  await expect(page.getByText('cover-image.jpg').first()).toBeVisible()
  await page.context().setOffline(true)
  let indexedDbUnavailable = false

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.evaluate(async () => {
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('edgecms')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction('mediaQueue', 'readwrite')
            tx.onerror = () => reject(tx.error)
            tx.oncomplete = () => {
              db.close()
              resolve()
            }
            tx.objectStore('mediaQueue').add({
              tenantSlug: 'acme',
              type: 'delete',
              payload: { ids: ['asset-1'] },
              status: 'pending',
              createdAt: new Date().toISOString(),
            })
          }
        })
      })
      break
    } catch (error) {
      if (isIndexedDbSecurityError(error)) {
        indexedDbUnavailable = true
        break
      }
      if (attempt === 2) throw error
      await page.waitForTimeout(150)
    }
  }

  test.skip(indexedDbUnavailable, 'IndexedDB is unavailable in this browser context')

  await page.context().setOffline(false)
  await page.getByRole('button', { name: 'Sync Queue' }).click()

  await expect
    .poll(async () => {
      return page.evaluate(async () => {
        return new Promise<number>((resolve, reject) => {
          const request = indexedDB.open('edgecms')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction('mediaQueue', 'readonly')
            const countRequest = tx.objectStore('mediaQueue').index('status').count('pending')
            countRequest.onerror = () => reject(countRequest.error)
            countRequest.onsuccess = () => {
              db.close()
              resolve(countRequest.result)
            }
          }
        })
      })
    })
    .toBe(0)
})

test('smoke: admin surfaces render users and webhooks', async ({ page }) => {
  await page.goto('/tenants/acme/users')

  await expect(page.getByRole('heading', { name: 'User List' })).toBeVisible()
  await expect(page.getByText('editor_user').first()).toBeVisible()
  await expect(page.getByText('editor@example.com').first()).toBeVisible()

  await page.goto('/tenants/acme/webhooks')

  await expect(page.getByRole('heading', { name: 'Webhooks' })).toBeVisible()
  await expect(page.getByText('https://example.com/edgecms-webhook').first()).toBeVisible()
  await expect(page.getByText('entry.created').first()).toBeVisible()
})

test('smoke: routing edge cases keep tenant context and not-found page alive', async ({ page }) => {
  const tenantScopedRequests: string[] = []
  page.on('request', (request) => {
    const url = request.url()
    if (url.includes('/api/tenants/acme/admin/')) {
      tenantScopedRequests.push(url)
    }
  })

  await page.goto('/tenants/acme/collections')
  await expect.poll(() => tenantScopedRequests.length).toBeGreaterThan(0)

  await page.goto('/tenants/acme/nonexistent-page')
  await expect(page.locator('body')).toBeVisible()
})

test('smoke: scheduled publish visibility shows scheduled entries', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')

  await expect(page.getByRole('heading', { name: 'Publishing Schedule' })).toBeVisible()
  await expect(page.getByText('Launch Post')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Publish Now' })).toBeVisible()
})

test('smoke: first publish is readable through public API', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')

  const publicEntry = await page.evaluate(async () => {
    const publishResponse = await fetch('/api/tenants/acme/admin/commands', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'publishNow',
        payload: { entryId: 'entry-2' },
        actor: { source: 'admin' },
        timestamp: new Date().toISOString(),
      }),
    })
    if (!publishResponse.ok) {
      return {
        ok: false,
        status: publishResponse.status,
        body: await publishResponse.json(),
      }
    }

    const response = await fetch('/api/tenants/acme/public/posts/launch-post')
    return {
      ok: response.ok,
      status: response.status,
      body: await response.json(),
    }
  })

  expect(publicEntry.ok).toBe(true)
  expect(publicEntry.status).toBe(200)
  expect(publicEntry.body).toMatchObject({
    slug: 'launch-post',
    data: { title: 'Launch Post' },
  })
})

test('publishing from row actions updates the selected entry only', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries')
  await page.getByRole('button', { name: 'Actions for hello-world' }).press('Enter')
  await page.getByRole('menuitem', { name: 'Publish', exact: true }).press('Enter')
  await expect(page.getByRole('row').filter({ hasText: 'Hello World' })).toContainText('Published')
  await expect(page.getByRole('row').filter({ hasText: 'Launch Post' })).toContainText('Scheduled')
})
