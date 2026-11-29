import { expect, type Page, test } from '@playwright/test'
import {
  assetRenameHandler,
  assetsDeleteHandler,
  assetUploadHandler,
  authSessionHandler,
  bootstrapStatusHandler,
  captureSnapshot,
  collectionDetailHandler,
  type CommandHandlers,
  commandsHandler,
  createEntryHandler,
  deleteEntryHandler,
  ensureSnapshotDir,
  entriesListHandler,
  installMockApi,
  resourceListHandler,
  schedulePublishHandler,
  statusTransitionHandler,
  syncPushHandler,
  syncPullHandler,
  syncStreamHandler,
  tenantDetailHandler,
  tenantsListHandler,
} from './e2e-helpers'
import type { Asset, Collection, Entry, Tenant } from './mock-api'
import { fulfillJson, SESSION_CACHE, nowIso } from './mock-api'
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
  lastDeliveryStatus?: 'delivered' | 'failed'
}

type User = {
  id: string
  firstName: string
  lastName: string
  username: string
  email: string
  phoneNumber?: string
  status: 'active' | 'invited' | 'suspended'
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
  publishNow: statusTransitionHandler('published'),
  unpublishNow: statusTransitionHandler('draft'),
  schedulePublish: schedulePublishHandler,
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
      commandsHandler(state, commandHandlers),
      syncPushHandler(state, commandHandlers),
      syncPullHandler,
      resourceListHandler('/admin/assets', (core) => core.assets),
      resourceListHandler('/admin/webhooks', (core) => core.webhooks),
      resourceListHandler('/admin/users', (core) => core.users),
      assetsDeleteHandler,
      assetRenameHandler,
      assetUploadHandler,
    ],
    { matchBareApiPath: true },
  )
}

test.beforeAll(() => {
  ensureSnapshotDir()
})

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

test('visual: authentication sign-in renders login card and credentials form', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.removeItem('edgecms:auth-session-cache')
      localStorage.removeItem('edgecms:active-tenant')
    } catch {
    }
  })
  await page.route('**://*/api/auth/**', async (route) => {
    await fulfillJson(route, { data: null, session: null, user: null }, 401)
  })

  await page.goto('/sign-in')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'EdgeCMS' })).toBeVisible()
  await expect(page.getByText('Sign in').first()).toBeVisible()
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Password' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()

  await captureSnapshot(page, '00-sign-in.png')
})

test('visual: collections management view renders sidebar, header, and collection cards', async ({ page }) => {
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await expect(page.getByText('Posts').first()).toBeVisible()
  await expect(page.getByText('Site Settings').first()).toBeVisible()

  await captureSnapshot(page, '01-collections-dashboard.png')
})

test('visual: entries list view displays posts table, status badges, and action buttons', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Posts' })).toBeVisible()
  await expect(page.getByText('hello-world').first()).toBeVisible()

  await captureSnapshot(page, '02-entry-list.png')
})

test('visual: entry create form renders all input fields, slug generator, and action bar', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries/create')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByLabel(/title/i)).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Slug' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible()

  await page.getByLabel(/title/i).fill('Modern Edge Publishing Guide')
  await page.getByRole('textbox', { name: 'Slug' }).fill('modern-edge-publishing-guide')

  await captureSnapshot(page, '03-entry-editor.png')
})

test('visual: media manager displays asset grid, breadcrumb navigation, and upload tools', async ({ page }) => {
  await page.goto('/tenants/acme/media')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByText('cover-image.jpg').first()).toBeVisible()
  await expect(page.getByText('docs').first()).toBeVisible()

  await captureSnapshot(page, '04-media-manager.png')
})

test('visual: publishing schedule overview renders scheduled timeline and status controls', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Publishing Schedule' })).toBeVisible()
  await expect(page.getByText('Launch Post')).toBeVisible()

  await captureSnapshot(page, '05-publishing-schedule.png')
})

test('visual: user management admin view renders user directory and permission roles', async ({ page }) => {
  await page.goto('/tenants/acme/users')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'User List' })).toBeVisible()
  await expect(page.getByText('editor_user').first()).toBeVisible()

  await captureSnapshot(page, '06-users-admin.png')
})

test('visual: responsive mobile viewport cleanly scales navigation and workspace', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()

  await captureSnapshot(page, '07-mobile-workspace.png')
})

test('visual: webhooks management view renders endpoint list and subscription details', async ({ page }) => {
  await page.goto('/tenants/acme/webhooks')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Webhooks' })).toBeVisible()
  await expect(page.getByText('https://example.com/edgecms-webhook')).toBeVisible()

  await captureSnapshot(page, '08-webhooks-management.png')
})

test('visual: schema builder view renders collection configuration and field setup', async ({ page }) => {
  await page.goto('/tenants/acme/collections/create')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Create Collection' })).toBeVisible()
  await expect(page.getByLabel(/name/i).first()).toBeVisible()

  await captureSnapshot(page, '09-collection-builder.png')
})

test('visual: superadmin tenants view renders tenant directory and workspace controls', async ({ page }) => {
  await page.goto('/admin/tenants')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible()
  await expect(page.getByText('Acme Inc').first()).toBeVisible()

  await captureSnapshot(page, '10-tenants-admin.png')
})

test('visual: dark theme mode properly styles workspace and high-contrast components', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    try {
      document.cookie = 'vite-ui-theme=dark; path=/; max-age=31536000'
    } catch {
    }
  })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await expect(page.getByText('Posts').first()).toBeVisible()

  await captureSnapshot(page, '11-dark-mode-workspace.png')
})
