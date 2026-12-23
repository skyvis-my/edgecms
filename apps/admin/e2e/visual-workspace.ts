import type { Page } from '@playwright/test'
import {
  assetRenameHandler,
  assetsDeleteHandler,
  assetUploadHandler,
  sessionHandler,
  type MockRouteHandler,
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
  schedulePublishHandler,
  statusTransitionHandler,
  syncPushHandler,
  syncPullHandler,
  syncStreamHandler,
  tenantDetailHandler,
  tenantsListHandler,
} from './e2e-helpers'
import type { Asset, Collection, Entry, Tenant } from './mock-api'
import { SESSION_CACHE, nowIso } from './mock-api'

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
          { name: 'body', type: 'text', required: false, localizable: false, options: { component: 'textarea' } },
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
          title: 'Launch Post — A field guide to planning the first week of a new publication',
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

export async function installVisualWorkspace(
  page: Page,
  session = SESSION_CACHE,
  handlers: MockRouteHandler[] = [],
) {
  const state = buildInitialState()
  await page.addInitScript((session) => {
    localStorage.setItem('edgecms:auth-session-cache', JSON.stringify(session))
    localStorage.setItem('edgecms:active-tenant', 'acme')
  }, session)

  await installMockApi(
    page,
    state,
    [
      bootstrapStatusHandler({ requireGet: true }),
      sessionHandler(session),
      ...handlers,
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
      resourceListHandler('/admin/webhooks', (core) => core.webhooks),
      resourceListHandler('/admin/users', (core) => core.users),
      assetsDeleteHandler,
      assetRenameHandler,
      assetUploadHandler,
    ],
    { matchBareApiPath: true },
  )
}
