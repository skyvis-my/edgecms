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
  it('adds singleton collections as direct links under General', () => {
    const groups = buildNavGroups(sidebarData.navGroups, [
      makeCollection({ id: 's1', name: 'Site Settings', singleton: true }),
      makeCollection({ id: 'c2', name: 'Blog', singleton: false }),
      makeCollection({ id: 's3', name: 'Homepage', singleton: true }),
    ])

    const cmsGroup = groups.find((group) =>
      group.items.some((item) => item.title === 'Collections')
    )
    expect(cmsGroup).toBeDefined()

    expect(cmsGroup?.items).toContainEqual({
      title: 'Site Settings',
      badge: 'Singleton',
      url: '/collections/s1/entries',
    })
    expect(cmsGroup?.items).toContainEqual({
      title: 'Homepage',
      badge: 'Singleton',
      url: '/collections/s3/entries',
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
