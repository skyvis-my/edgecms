import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import type { NavGroup, NavItem } from '../types'

function prefixTenantNavPath(path: string, tenantSlug: string | null): string {
  if (!tenantSlug || !path.startsWith('/')) {
    return path
  }
  if (path === '/' || path === '/admin' || path.startsWith('/admin/')) {
    return path
  }
  if (path === '/admin/tenants' || path.startsWith('/admin/tenants/')) {
    return path
  }
  const tenantPrefix = `/tenants/${tenantSlug}`
  if (path === tenantPrefix || path.startsWith(`${tenantPrefix}/`)) {
    return path
  }
  return `${tenantPrefix}${path}`
}

function mapNavItemsWithTenantPrefix(
  items: NavGroup['items'],
  tenantSlug: string | null
): NavGroup['items'] {
  return items.map((item): NavItem => {
    if ('items' in item) {
      return {
        ...item,
        items: item.items.map((child) => ({
          ...child,
          url: prefixTenantNavPath(child.url, tenantSlug),
        })),
      }
    }
    return {
      ...item,
      url: prefixTenantNavPath(item.url, tenantSlug),
    }
  })
}

export function buildNavGroups(
  baseNavGroups: NavGroup[],
  collections?: CollectionDefinition[],
  tenantSlug: string | null = null
): NavGroup[] {
  const navGroups = baseNavGroups.map((group) => ({
    ...group,
    items: mapNavItemsWithTenantPrefix(group.items, tenantSlug),
  }))

  if (!collections?.length) {
    return navGroups
  }

  const singletonItems = collections
    .filter((collection) => collection.singleton)
    .map((collection) => ({
      title: collection.name,
      badge: 'Singleton',
      url: prefixTenantNavPath(`/collections/${collection.id}/entries`, tenantSlug),
    }))

  if (singletonItems.length === 0) {
    return navGroups
  }

  return navGroups.map((group) => {
    const collectionsIndex = group.items.findIndex((item) => item.title === 'Collections')
    if (collectionsIndex === -1) {
      return group
    }

    const withoutExistingSingletons = group.items.filter(
      (item) => !('badge' in item && item.badge === 'Singleton')
    )
    const singletonInsertIndex = withoutExistingSingletons.findIndex(
      (item) => item.title === 'Collections'
    )

    const before = withoutExistingSingletons.slice(0, singletonInsertIndex + 1)
    const after = withoutExistingSingletons.slice(singletonInsertIndex + 1)

    return {
      ...group,
      items: [...before, ...singletonItems, ...after],
    }
  })
}
