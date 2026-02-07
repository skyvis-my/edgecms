import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import type { NavGroup } from '../types'

export function buildNavGroups(
  baseNavGroups: NavGroup[],
  collections?: CollectionDefinition[]
): NavGroup[] {
  if (!collections?.length) {
    return baseNavGroups
  }

  const singletonItems = collections
    .filter((collection) => collection.singleton)
    .map((collection) => ({
      title: collection.name,
      badge: 'Singleton',
      url: `/collections/${collection.id}/entries`,
    }))

  if (singletonItems.length === 0) {
    return baseNavGroups
  }

  return baseNavGroups.map((group) => {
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
