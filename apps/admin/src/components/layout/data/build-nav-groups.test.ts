import { describe, expect, it } from 'bun:test'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { buildNavGroups } from './build-nav-groups'
import { sidebarData } from './sidebar-data'

function makeCollection(overrides: Partial<CollectionDefinition>): CollectionDefinition {
  return {
    id: 'c1',
    name: 'Site Settings',
    slug: 'site-settings',
    singleton: true,
    fields: [],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: '2026-02-07T00:00:00.000Z',
    updatedAt: '2026-02-07T00:00:00.000Z',
    ...overrides,
  }
}

describe('buildNavGroups', () => {
  it('prefixes sidebar routes with /tenants/:slug in tenant mode', () => {
    const groups = buildNavGroups(sidebarData.navGroups, undefined, 'acme')
    const cmsGroup = groups.find((group) => group.title === 'CMS')
    const collectionsItem = cmsGroup?.items.find((item) => item.title === 'Collections')
    expect(collectionsItem).toMatchObject({ url: '/tenants/acme/collections' })
  })

  it('prefixes sync route with /tenants/:slug in tenant mode', () => {
    const groups = buildNavGroups(sidebarData.navGroups, undefined, 'acme')
    const systemGroup = groups.find((group) => group.title === 'System')
    const syncItem = systemGroup?.items.find((item) => item.title === 'Sync')
    expect(syncItem).toMatchObject({ url: '/tenants/acme/sync' })
  })

  it('does not prefix global tenant admin routes', () => {
    const groups = buildNavGroups(sidebarData.navGroups, undefined, 'acme')
    const adminGroup = groups.find((group) => group.title === 'Administration')
    const tenantsItem = adminGroup?.items.find((item) => item.title === 'Tenants')
    expect(tenantsItem).toMatchObject({ url: '/admin/tenants' })
  })

  it('does not prefix root-level global routes in tenant mode', () => {
    const groups = buildNavGroups(
      [
        {
          title: 'Global',
          items: [{ title: 'Dashboard', url: '/' }],
        },
      ],
      undefined,
      'acme'
    )

    expect(groups[0]?.items[0]).toMatchObject({ url: '/' })
  })

  it('adds singleton collections as direct links under General', () => {
    const groups = buildNavGroups(
      sidebarData.navGroups,
      [
        makeCollection({ id: 's1', name: 'Site Settings', singleton: true }),
        makeCollection({ id: 'c2', name: 'Blog', singleton: false }),
        makeCollection({ id: 's3', name: 'Homepage', singleton: true }),
      ],
      'acme'
    )

    const cmsGroup = groups.find((group) =>
      group.items.some((item) => item.title === 'Collections')
    )
    expect(cmsGroup).toBeDefined()

    expect(cmsGroup?.items).toContainEqual({
      title: 'Site Settings',
      badge: 'Singleton',
      url: '/tenants/acme/collections/s1/entries',
    })
    expect(cmsGroup?.items).toContainEqual({
      title: 'Homepage',
      badge: 'Singleton',
      url: '/tenants/acme/collections/s3/entries',
    })
  })

  it('does not add singleton links when there are no singleton collections', () => {
    const groups = buildNavGroups(sidebarData.navGroups, [
      makeCollection({ id: 'c2', name: 'Blog', singleton: false }),
    ])

    const cmsGroup = groups.find((group) =>
      group.items.some((item) => item.title === 'Collections')
    )
    const singletonLinks = cmsGroup?.items.filter(
      (item) => 'badge' in item && item.badge === 'Singleton'
    )
    expect(singletonLinks).toEqual([])
  })
})
