import { z } from 'zod'
import { FIELD_TYPES } from '@/features/collections/api/collections-api'
import type {
  CollectionDefinition,
  FieldDefinition,
} from '@/features/collections/api/collections-api'

const ALLOWED_ARRAY_ITEM_TYPES = FIELD_TYPES.filter(
  (type) => type !== 'relation' && type !== 'array'
)

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function hasOwn(object: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function normalizeRelationType(field: FieldDefinition): string {
  return (field.options?.relationType as string | undefined) ?? 'one-to-many'
}

function isArrayField(field: FieldDefinition): boolean {
  return field.type === 'array'
}

function isSelectMultiple(field: FieldDefinition): boolean {
  return field.options?.multiple === true
}

function isAllowedArrayItemType(value: unknown): value is FieldDefinition['type'] {
  return (
    typeof value === 'string' &&
    (ALLOWED_ARRAY_ITEM_TYPES as readonly string[]).includes(value)
  )
}

type ArrayItemField = {
  name: string
  type: FieldDefinition['type']
  required: boolean
}

function getArrayItemFields(field: FieldDefinition): ArrayItemField[] {
  const raw = field.options?.itemFields
  if (!Array.isArray(raw)) return []

  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const candidate = item as Record<string, unknown>
      const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
      const type = typeof candidate.type === 'string' ? candidate.type : 'text'
      const required = candidate.required === true
      if (!name || !isAllowedArrayItemType(type)) return null
      return { name, type: type as FieldDefinition['type'], required }
    })
    .filter((item): item is ArrayItemField => Boolean(item))
}

function parseJsonString(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return null
  return JSON.parse(trimmed)
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function isPlainObjectValue(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isMeaningfulRelationValue(field: FieldDefinition, value: unknown): boolean {
  if (normalizeRelationType(field) === 'one-to-one') return isNonEmptyString(value)
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
}

function isMeaningfulMediaValue(value: unknown): boolean {
  if (typeof value === 'string') return isNonEmptyString(value)
  if (!isPlainObjectValue(value)) return false
  return isNonEmptyString((value as Record<string, unknown>).assetId)
}

function getSelectValues(field: FieldDefinition, value: unknown): unknown[] {
  if (!isSelectMultiple(field)) return [value]
  return Array.isArray(value) ? value : []
}

function isMeaningfulSelectValue(field: FieldDefinition, value: unknown): boolean {
  const values = getSelectValues(field, value)
  return values.length > 0 && values.every(isNonEmptyString)
}

function isMeaningfulScalarValue(field: FieldDefinition, value: unknown): boolean {
  if (value === undefined || value === null) return false

  if (field.type === 'boolean') return typeof value === 'boolean'
  if (field.type === 'number') return isFiniteNumber(value)
  if (field.type === 'json') return true
  if (field.type === 'array') {
    // Items of a flat array field: scalars are meaningful when present.
    if (typeof value === 'string') return value.trim().length > 0
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value === 'boolean') return true
    return isPlainObjectValue(value) && Object.keys(value as Record<string, unknown>).length > 0
  }
  if (field.type === 'relation') return isMeaningfulRelationValue(field, value)
  if (field.type === 'media') return isMeaningfulMediaValue(value)
  if (field.type === 'select') return isMeaningfulSelectValue(field, value)

  return isNonEmptyString(value)
}

function isMeaningfulValue(field: FieldDefinition, value: unknown): boolean {
  if (isArrayField(field)) {
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => isMeaningfulScalarValue(field, item))
    )
  }
  return isMeaningfulScalarValue(field, value)
}

function buildScalarFieldSchema(field: FieldDefinition): z.ZodTypeAny {
  switch (field.type) {
    case 'text':
    case 'richtext':
    case 'markdown':
      return z.string()
    case 'email':
      // PE-277: mirror server formats (field-validation) client-side for
      // non-empty values; emptiness stays with the required refine.
      return z
        .string()
        .refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), {
          message: `${field.name} must be a valid email address`,
        })
    case 'url':
      return z.string().refine(
        (v) => {
          if (v === '') return true
          try {
            const u = new URL(v)
            return u.protocol === 'http:' || u.protocol === 'https:'
          } catch {
            return false
          }
        },
        { message: `${field.name} must be a valid URL` }
      )
    case 'color':
      return z.string().refine(
        (v) => v === '' || /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v),
        { message: `${field.name} must be a valid hex color` }
      )
    case 'slug':
      // R40 PE-38: mirror the API slug pattern client-side (empty string
      // stays valid here; the required refine below owns emptiness).
      return z
        .string()
        .regex(/^([a-z0-9]+(?:-[a-z0-9]+)*)?$/, `${field.name} must be a valid slug`)
    case 'select':
      if (isSelectMultiple(field)) {
        return z.array(z.string())
      }
      return z.string()
    case 'media':
      return z.union([
        z.string(),
        z.object({
          assetId: z.string().min(1),
          variant: z.string().optional(),
        }),
      ])
    case 'relation': {
      const relationType = normalizeRelationType(field)
      if (relationType === 'one-to-one') {
        return z.string()
      }
      return z.array(z.string())
    }
    case 'number':
      return z.number().finite()
    case 'boolean':
      return z.boolean()
    case 'date':
      return z
        .string()
        .min(1, `${field.name} is required`)
        .refine((value) => !Number.isNaN(Date.parse(value)), {
          message: `${field.name} is invalid`,
        })
    case 'json':
      return z.union([
        z.string().transform((value, ctx) => {
          try {
            return parseJsonString(value)
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `${field.name} must be valid JSON`,
            })
            return z.NEVER
          }
        }),
        z.array(z.unknown()),
        z.record(z.string(), z.unknown()),
        z.number().finite(),
        z.boolean(),
        z.null(),
      ])
    case 'array':
      return z.array(z.unknown())
    default:
      return z.string()
  }
}

function buildArrayItemShape(
  field: FieldDefinition,
  itemFields: ArrayItemField[]
): Record<string, z.ZodTypeAny> {
  const objectShape: Record<string, z.ZodTypeAny> = {}
  for (const itemField of itemFields) {
    const scalar = buildScalarFieldSchema({
      ...field,
      name: itemField.name,
      type: itemField.type,
      required: itemField.required,
      localizable: false,
      options: {},
    })
    objectShape[itemField.name] = itemField.required ? scalar : scalar.optional().nullable()
  }
  return objectShape
}

function wrapArraySchema(field: FieldDefinition, schema: z.ZodTypeAny): z.ZodTypeAny {
  const itemFields = getArrayItemFields(field)
  // No itemFields: scalar schema for type 'array' is already
  // z.array(z.unknown()) — wrapping again demanded array-of-arrays.
  if (itemFields.length === 0) return schema
  return z.array(z.object(buildArrayItemShape(field, itemFields)))
}

function wrapLocalizableSchema(field: FieldDefinition, schema: z.ZodTypeAny): z.ZodTypeAny {
  return z.record(z.string(), schema).refine((value) => Object.keys(value).length > 0, {
    message: `${field.name} requires at least one locale`,
  })
}

function buildRequiredCheck(field: FieldDefinition): (value: unknown) => boolean {
  if (!field.localizable) return (value) => isMeaningfulValue(field, value)
  return (value) =>
    Object.values(value as Record<string, unknown>).some((localeValue) =>
      isMeaningfulValue(field, localeValue)
    )
}

function buildFieldSchema(field: FieldDefinition): z.ZodTypeAny {
  let schema = buildScalarFieldSchema(field)

  if (isArrayField(field)) {
    schema = wrapArraySchema(field, schema)
  }

  if (field.localizable) {
    schema = wrapLocalizableSchema(field, schema)
  }

  if (field.required) {
    return schema.refine(buildRequiredCheck(field), `${field.name} is required`)
  }

  return schema.optional().nullable()
}

export function buildEntryFormSchema(fields: CollectionDefinition['fields']) {
  const dataShape: Record<string, z.ZodTypeAny> = {}

  for (const field of fields) {
    dataShape[field.name] = buildFieldSchema(field)
  }

  return z.object({
    slug: z.string().min(1, 'Slug is required'),
    status: z.enum(['draft', 'scheduled', 'published', 'archived']),
    data: z.object(dataShape),
  })
}

export type EntryFormValues = z.infer<ReturnType<typeof buildEntryFormSchema>>

function getDefaultScalarValue(field: FieldDefinition): unknown {
  if (isArrayField(field)) return []
  if (field.type === 'boolean') return false
  if (field.type === 'relation') {
    return normalizeRelationType(field) === 'one-to-one' ? '' : []
  }
  if (field.type === 'select' && isSelectMultiple(field)) return []
  if (field.type === 'json') return null
  return ''
}

export function buildInitialEntryData(collection: CollectionDefinition): Record<string, unknown> {
  const defaults: Record<string, unknown> = {}

  for (const field of collection.fields) {
    const baseValue = getDefaultScalarValue(field)
    if (field.localizable) {
      defaults[field.name] = { [collection.defaultLocale]: baseValue }
      continue
    }

    if (isArrayField(field)) {
      defaults[field.name] = []
      continue
    }

    defaults[field.name] =
      field.type === 'boolean'
        ? false
        : field.type === 'relation' || (field.type === 'select' && isSelectMultiple(field))
          ? baseValue
          : null
  }

  return defaults
}

function isPresentObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
}

function getNonEmptyMessage(error: Record<string, unknown>): string | undefined {
  const message = error.message
  return typeof message === 'string' && message.length > 0 ? message : undefined
}

function getLocaleErrorMessage(
  fieldError: Record<string, unknown>,
  activeLocale?: string
): string | undefined {
  if (!activeLocale || !hasOwn(fieldError, activeLocale)) return undefined
  const localeError = fieldError[activeLocale]
  if (!isPresentObject(localeError)) return undefined
  return getNonEmptyMessage(localeError)
}

export function getFieldErrorMessage(
  errors: Record<string, unknown> | undefined,
  fieldName: string,
  activeLocale?: string
): string | undefined {
  if (!errors || !hasOwn(errors, fieldName)) return undefined
  const fieldError = errors[fieldName]
  if (!isPresentObject(fieldError)) return undefined
  return getNonEmptyMessage(fieldError) ?? getLocaleErrorMessage(fieldError, activeLocale)
}

export function getAutosaveConflictWarning(args: {
  localVersion: number
  remoteVersion: number
}): string | undefined {
  if (args.remoteVersion <= args.localVersion) return undefined
  return 'Newer draft changes exist. Review the latest version before saving to avoid overwriting editor work.'
}
