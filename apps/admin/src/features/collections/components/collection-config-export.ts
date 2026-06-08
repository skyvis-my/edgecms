import type { CollectionDefinition } from '../api/collections-api'
import type { CollectionFormValues } from './collection-form'

type ExportableCollection = Pick<
  CollectionDefinition,
  'name' | 'slug' | 'singleton' | 'fields' | 'defaultLocale' | 'supportedLocales'
>

type CollectionExportInput = CollectionFormValues | ExportableCollection

function normalizeIdentifier(value: string): string {
  const identifier = value
    .trim()
    .replace(/[^a-zA-Z0-9_$]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((part, index) => {
      const lower = part.toLowerCase()
      return index === 0 ? lower : `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`
    })
    .join('')

  if (!identifier) {
    return 'collectionConfig'
  }

  return /^[a-zA-Z_$]/.test(identifier) ? identifier : `collection${identifier}`
}

function stableJson(value: unknown, indent = 2): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return item
    }

    return Object.keys(item)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = (item as Record<string, unknown>)[key]
        return result
      }, {})
  }, indent)
}

export function generateCollectionConfigExport(collection: CollectionExportInput): string {
  const exportName = `${normalizeIdentifier(collection.slug || collection.name)}Collection`
  const payload = {
    name: collection.name,
    slug: collection.slug,
    singleton: collection.singleton,
    defaultLocale: 'defaultLocale' in collection ? collection.defaultLocale : undefined,
    supportedLocales: 'supportedLocales' in collection ? collection.supportedLocales : undefined,
    fields: collection.fields,
  }
  const withoutUndefined = Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined)
  )

  return `export const ${exportName} = ${stableJson(withoutUndefined, 2)} as const\n`
}
