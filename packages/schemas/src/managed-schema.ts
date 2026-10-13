import { createHash } from 'node:crypto'
import { Type, createSchema } from './typebox'
import { collectionConfig, type CollectionConfig } from './collections'

export const managedSchemaOwnership = createSchema(
  Type.Union([Type.Literal('git'), Type.Literal('runtime')])
)
export type ManagedSchemaOwnership = typeof managedSchemaOwnership.infer

export const schemaDiffSeverity = createSchema(
  Type.Union([Type.Literal('safe'), Type.Literal('breaking')])
)
export type SchemaDiffSeverity = typeof schemaDiffSeverity.infer

export const fieldDiffAction = createSchema(
  Type.Union([
    Type.Literal('added'),
    Type.Literal('removed'),
    Type.Literal('modified'),
    Type.Literal('unchanged'),
  ])
)
export type FieldDiffAction = typeof fieldDiffAction.infer

export const fieldDiffItem = createSchema(
  Type.Object({
    fieldName: Type.String(),
    action: fieldDiffAction,
    severity: schemaDiffSeverity,
    description: Type.String(),
  })
)
export type FieldDiffItem = typeof fieldDiffItem.infer

export const schemaDiffResult = createSchema(
  Type.Object({
    status: Type.Union([
      Type.Literal('identical'),
      Type.Literal('compatible'),
      Type.Literal('breaking'),
    ]),
    summary: Type.Object({
      added: Type.Integer({ minimum: 0 }),
      removed: Type.Integer({ minimum: 0 }),
      modified: Type.Integer({ minimum: 0 }),
      unchanged: Type.Integer({ minimum: 0 }),
    }),
    fieldDiffs: Type.Array(fieldDiffItem),
  })
)
export type SchemaDiffResult = typeof schemaDiffResult.infer

export const managedCollectionManifest = createSchema(
  Type.Object({
    schema: collectionConfig,
    schemaHash: Type.String({ minLength: 1 }),
    managedBy: managedSchemaOwnership,
    version: Type.Integer({ minimum: 1 }),
    updatedAt: Type.String(),
  })
)
export type ManagedCollectionManifest = typeof managedCollectionManifest.infer

/**
 * Normalizes and deterministically serializes a CollectionConfig.
 * Fields and options keys are sorted alphabetically.
 */
export function canonicalizeCollectionSchema(config: CollectionConfig): string {
  const sortedFields = [...config.fields]
    .map((field) => ({
      name: field.name,
      type: field.type,
      required: Boolean(field.required),
      localizable: Boolean(field.localizable),
      options: field.options
        ? Object.keys(field.options)
            .sort()
            .reduce<Record<string, unknown>>((acc, key) => {
              acc[key] = field.options![key]
              return acc
            }, {})
        : undefined,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const normalized = {
    defaultLocale: config.defaultLocale ?? 'en',
    fields: sortedFields,
    name: config.name.trim(),
    singleton: Boolean(config.singleton),
    slug: config.slug.trim(),
    supportedLocales: config.supportedLocales ? [...config.supportedLocales].sort() : undefined,
  }

  return JSON.stringify(normalized, Object.keys(normalized).sort())
}

/**
 * Computes a deterministic SHA-256 hash of a collection schema.
 */
export function computeSchemaHash(config: CollectionConfig): string {
  const canonical = canonicalizeCollectionSchema(config)
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Compares two collection schemas and classifies field additions, removals, and modifications
 * according to backwards-compatibility rules.
 */
export function diffCollectionSchemas(
  current: CollectionConfig,
  incoming: CollectionConfig
): SchemaDiffResult {
  const currentMap = new Map(current.fields.map((f) => [f.name, f]))
  const incomingMap = new Map(incoming.fields.map((f) => [f.name, f]))

  const fieldDiffs: FieldDiffItem[] = []
  let added = 0
  let removed = 0
  let modified = 0
  let unchanged = 0

  // Check incoming fields
  for (const [name, inField] of incomingMap) {
    const curField = currentMap.get(name)
    if (!curField) {
      added += 1
      const isBreaking = inField.required
      fieldDiffs.push({
        fieldName: name,
        action: 'added',
        severity: isBreaking ? 'breaking' : 'safe',
        description: isBreaking
          ? `Added required field '${name}' without default value`
          : `Added optional field '${name}'`,
      })
    } else {
      // Check modifications
      const typeChanged = curField.type !== inField.type
      const becameRequired = !curField.required && inField.required
      const optionsChanged = JSON.stringify(curField.options) !== JSON.stringify(inField.options)
      const localizableChanged = curField.localizable !== inField.localizable

      if (typeChanged || becameRequired) {
        modified += 1
        const reason = typeChanged
          ? `Field type changed from '${curField.type}' to '${inField.type}'`
          : `Field changed from optional to required`
        fieldDiffs.push({
          fieldName: name,
          action: 'modified',
          severity: 'breaking',
          description: reason,
        })
      } else if (optionsChanged || localizableChanged) {
        modified += 1
        fieldDiffs.push({
          fieldName: name,
          action: 'modified',
          severity: 'safe',
          description: localizableChanged
            ? `Field localization setting updated`
            : `Field options updated`,
        })
      } else {
        unchanged += 1
        fieldDiffs.push({
          fieldName: name,
          action: 'unchanged',
          severity: 'safe',
          description: `Field '${name}' is unchanged`,
        })
      }
    }
  }

  // Check removed fields
  for (const [name] of currentMap) {
    if (!incomingMap.has(name)) {
      removed += 1
      fieldDiffs.push({
        fieldName: name,
        action: 'removed',
        severity: 'breaking',
        description: `Field '${name}' was removed`,
      })
    }
  }

  const hasBreaking = fieldDiffs.some((d) => d.severity === 'breaking')
  const isIdentical = added === 0 && removed === 0 && modified === 0

  const status = isIdentical ? 'identical' : hasBreaking ? 'breaking' : 'compatible'

  return {
    status,
    summary: { added, removed, modified, unchanged },
    fieldDiffs,
  }
}

/**
 * Validates whether an incoming schema mutation is permitted on a managed collection.
 * Rejects mutations if the collection is Git-managed unless allowManagedBypass is explicitly true.
 */
export function validateManagedSchemaMutation(
  manifest: ManagedCollectionManifest,
  incoming: CollectionConfig,
  allowManagedBypass = false
): { allowed: boolean; reason?: string; diff: SchemaDiffResult } {
  const diff = diffCollectionSchemas(manifest.schema, incoming)
  if (diff.status === 'identical') {
    return { allowed: true, diff }
  }

  if (manifest.managedBy === 'git' && !allowManagedBypass) {
    return {
      allowed: false,
      reason:
        'Collection schema is Git-managed. Runtime mutations are locked until transferred to runtime ownership or bypass flag is supplied.',
      diff,
    }
  }

  return { allowed: true, diff }
}
