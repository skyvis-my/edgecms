import type { Route } from '@playwright/test'

/**
 * Shared fixtures for the admin Playwright e2e specs (comprehensive-e2e,
 * prd-smoke, visual-chrome). These types, constants and helpers were
 * byte-identical across the three specs; per-spec mock state, command
 * handling and route setups intentionally diverge and stay in each spec.
 */

export type Tenant = {
  id: string
  name: string
  slug: string
  status: 'active' | 'suspended'
  localeCatalog: string[]
  createdAt: string
  updatedAt: string
}

export type Collection = {
  id: string
  name: string
  slug: string
  singleton: boolean
  fields: Array<{
    name: string
    type: string
    required: boolean
    localizable: boolean
  }>
  defaultLocale: string
  supportedLocales: string[]
  createdAt: string
  updatedAt: string
}

export type Entry = {
  id: string
  collectionId: string
  slug: string
  status: 'draft' | 'scheduled' | 'published' | 'archived'
  data: Record<string, unknown>
  version: number
  createdAt: string
  updatedAt: string
}

export type Asset = {
  id: string
  filename: string
  mimeType: string
  size: number
  variants: unknown[]
}

export const SESSION_CACHE = {
  user: {
    id: 'user-admin',
    name: 'Admin User',
    email: 'admin@example.com',
    role: 'admin',
  },
  session: {
    expiresAt: '2099-01-01T00:00:00.000Z',
  },
}

export const nowIso = () => new Date().toISOString()

export async function fulfillJson(route: Route, data: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(data),
  })
}

export function parseCommandPayload(payload: unknown): {
  type?: string
  payload?: Record<string, unknown>
} {
  if (typeof payload !== 'object' || payload === null) return {}
  const candidate = payload as Record<string, unknown>
  return {
    type: typeof candidate.type === 'string' ? candidate.type : undefined,
    payload:
      typeof candidate.payload === 'object' && candidate.payload !== null
        ? (candidate.payload as Record<string, unknown>)
        : undefined,
  }
}
