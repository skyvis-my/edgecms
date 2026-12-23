// R39 P2: field-value validation extracted from entries.service so
// collections.service can validate field defaultValues at schema save
// without importing the entries service (that direction is heavy and
// cycle-prone). entries.service re-exports validateEntryFieldData.

export type FieldDefinitionValidation = {
  name: string
  type: string
  required: boolean
  localizable: boolean
  options?: Record<string, unknown>
}

export function normalizeRelationType(field: FieldDefinitionValidation): string {
  return (field.options?.relationType as string | undefined) ?? 'one-to-many'
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const BLANK_STRING_TYPES = new Set([
  'text',
  'richtext',
  'date',
  'media',
  'markdown',
  'select',
  'email',
  'url',
  'slug',
  'color',
])

export const RELATION_IDS_MAX = 100

/**
 * R8 P1#3: entry relation ids in `data` were shape-checked only — any
 * client could store nonexistent, wrong-collection or cross-tenant ids,
 * and the relations TABLE (the only thing populate reads) was never
 * synced from entry writes. These helpers close both halves:
 * validateEntryRelationTargets hard-fails writes whose relation ids do
 * not resolve (tenant-scoped) to the field's configured target
 * collection; syncEntryRelationRows reconciles the relations table to
 * the committed data (existing targets only — rollback/duplicate paths
 * prune dead ids instead of failing).
 */

function isMissingFieldValue(field: FieldDefinitionValidation, value: unknown): boolean {
  if (value === undefined || value === null) return true

  // R37 P1-3: multiple-select stores arrays; [] is the missing value.
  if (field.type === 'select' && field.options?.multiple === true) {
    return Array.isArray(value) && value.length === 0
  }
  if (BLANK_STRING_TYPES.has(field.type)) {
    return typeof value === 'string' && value.trim().length === 0
  }
  if (field.type === 'relation') {
    if (normalizeRelationType(field) === 'one-to-one') {
      return typeof value === 'string' && value.trim().length === 0
    }
    return Array.isArray(value) && value.length === 0
  }
  if (field.type === 'array') {
    return Array.isArray(value) && value.length === 0
  }
  return false
}

export type FieldValidationResult = { valid: true } | { valid: false; error: string }

function validateMediaFieldValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (typeof value === 'string' && value.trim().length > 0) {
    return { valid: true }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      valid: false,
      error: `Field '${field.name}' must be a media URL string or object with assetId`,
    }
  }
  const record = value as Record<string, unknown>
  const assetId = record.assetId
  if (typeof assetId !== 'string' || assetId.trim().length === 0) {
    return { valid: false, error: `Field '${field.name}' media object must include assetId` }
  }
  if (record.variant !== undefined && typeof record.variant !== 'string') {
    return { valid: false, error: `Field '${field.name}' media variant must be a string` }
  }
  return { valid: true }
}

function validateRelationFieldValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (normalizeRelationType(field) === 'one-to-one') {
    if (typeof value !== 'string') {
      return { valid: false, error: `Field '${field.name}' must be an entry id string` }
    }
    return { valid: true }
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    return {
      valid: false,
      error: `Field '${field.name}' must be an array of entry id strings`,
    }
  }
  // R35 P3-AE: empty or duplicated relation ids are a client error.
  if (value.length === 0 || new Set(value).size !== value.length) {
    return {
      valid: false,
      error: `Field '${field.name}' must contain unique entry ids`,
    }
  }
  return { valid: true }
}

function validateFieldValueType(
  field: FieldDefinitionValidation,
  value: unknown
): { valid: true } | { valid: false; error: string } {
  switch (field.type) {
    case 'text':
    case 'richtext': {
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a string` }
      }
      // R37 P2-12: enforce declared length/pattern constraints.
      const textOptions = field.options ?? {}
      const minLength = textOptions.minLength
      if (typeof minLength === 'number' && value.length < minLength) {
        return {
          valid: false,
          error: `Field '${field.name}' must be at least ${minLength} characters`,
        }
      }
      const maxLength = textOptions.maxLength
      if (typeof maxLength === 'number' && value.length > maxLength) {
        return {
          valid: false,
          error: `Field '${field.name}' must be at most ${maxLength} characters`,
        }
      }
      const pattern = textOptions.pattern
      if (typeof pattern === 'string' && pattern.length > 0) {
        let regex: RegExp
        try {
          regex = new RegExp(pattern)
        } catch {
          return { valid: false, error: `Field '${field.name}' has an invalid pattern option` }
        }
        if (!regex.test(value)) {
          return { valid: false, error: `Field '${field.name}' must match pattern ${pattern}` }
        }
      }
      return { valid: true }
    }

    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { valid: false, error: `Field '${field.name}' must be a finite number` }
      }
      // R37 P2-12: enforce declared bounds.
      const numberMin = field.options?.min
      if (typeof numberMin === 'number' && value < numberMin) {
        return { valid: false, error: `Field '${field.name}' must be at least ${numberMin}` }
      }
      const numberMax = field.options?.max
      if (typeof numberMax === 'number' && value > numberMax) {
        return { valid: false, error: `Field '${field.name}' must be at most ${numberMax}` }
      }
      return { valid: true }
    }

    case 'boolean':
      if (typeof value !== 'boolean') {
        return { valid: false, error: `Field '${field.name}' must be a boolean` }
      }
      return { valid: true }

    case 'date':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        return { valid: false, error: `Field '${field.name}' must be a valid ISO date string` }
      }
      return { valid: true }

    case 'media':
      return validateMediaFieldValue(field, value)

    case 'relation':
      return validateRelationFieldValue(field, value)

    case 'json':
      try {
        JSON.stringify(value)
        return { valid: true }
      } catch {
        return { valid: false, error: `Field '${field.name}' must be JSON-serializable` }
      }

    case 'markdown':
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a string` }
      }
      return { valid: true }

    case 'select': {
      // R35 P2-27: membership-check against declared choices (was:
      // string-only, so any value was stored and served).
      // R37 P1-3: Allow-multiple stores string arrays — validate each item.
      if (field.options?.multiple === true) {
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
          return {
            valid: false,
            error: `Field '${field.name}' must be an array of option values`,
          }
        }
        const multiChoices = ((field.options?.choices ?? []) as unknown[]) as Array<
          { value?: unknown } | string
        >
        if (multiChoices.length > 0) {
          const multiAllowed = multiChoices.map((c) => (typeof c === 'string' ? c : c?.value))
          const invalid = value.find((item) => !multiAllowed.includes(item))
          if (invalid !== undefined) {
            return {
              valid: false,
              error: `Field '${field.name}' must be one of: ${multiAllowed.join(', ')}`,
            }
          }
        }
        return { valid: true }
      }
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a string` }
      }
      const choices = ((field.options?.choices ?? []) as unknown[]) as Array<
        { value?: unknown } | string
      >
      if (choices.length > 0) {
        const allowed = choices.map((c) => (typeof c === 'string' ? c : c?.value))
        if (!allowed.includes(value)) {
          return {
            valid: false,
            error: `Field '${field.name}' must be one of: ${allowed.join(', ')}`,
          }
        }
      }
      return { valid: true }
    }

    case 'email':
      if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return { valid: false, error: `Field '${field.name}' must be a valid email address` }
      }
      return { valid: true }

    case 'url': {
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a valid URL` }
      }
      try {
        const parsed = new URL(value)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
      } catch {
        return { valid: false, error: `Field '${field.name}' must be a valid URL` }
      }
      return { valid: true }
    }

    case 'slug':
      if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
        return { valid: false, error: `Field '${field.name}' must be a valid slug` }
      }
      return { valid: true }

    case 'color':
      if (
        typeof value !== 'string' ||
        !/^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)
      ) {
        return { valid: false, error: `Field '${field.name}' must be a valid hex color` }
      }
      return { valid: true }

    case 'array': {
      if (!Array.isArray(value)) {
        return { valid: false, error: `Field '${field.name}' must be an array` }
      }
      // R37 P2-12: enforce declared item bounds + itemFields shapes.
      const minItems = field.options?.minItems
      if (typeof minItems === 'number' && value.length < minItems) {
        return {
          valid: false,
          error: `Field '${field.name}' must contain at least ${minItems} items`,
        }
      }
      const maxItems = field.options?.maxItems
      if (typeof maxItems === 'number' && value.length > maxItems) {
        return {
          valid: false,
          error: `Field '${field.name}' must contain at most ${maxItems} items`,
        }
      }
      const itemFields = field.options?.itemFields as
        | Array<{ name: string; type: string; required?: boolean }>
        | undefined
      if (Array.isArray(itemFields) && itemFields.length > 0) {
        for (const [itemIndex, item] of value.entries()) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            return {
              valid: false,
              error: `Field '${field.name}' item ${itemIndex} must be an object`,
            }
          }
          const record = item as Record<string, unknown>
          for (const itemField of itemFields) {
            const itemValue = record[itemField.name]
            if (itemValue === undefined || itemValue === null || itemValue === '') {
              if (itemField.required) {
                return {
                  valid: false,
                  error: `Field '${field.name}' item ${itemIndex} is missing required '${itemField.name}'`,
                }
              }
              continue
            }
            const itemValidation = validateFieldValueType(
              { name: `${field.name}.${itemField.name}`, type: itemField.type, options: {} } as Parameters<
                typeof validateFieldValueType
              >[0],
              itemValue
            )
            if (!itemValidation.valid) return itemValidation
          }
        }
      }
      return { valid: true }
    }

    default:
      // Fail-closed: unknown field types are never silently accepted.
      return {
        valid: false,
        error: `Field '${field.name}' has unsupported type '${field.type}'`,
      }
  }
}

export function validateEntryFieldData(
  data: Record<string, unknown>,
  fields: FieldDefinitionValidation[],
  requireRequiredFields: boolean
): { valid: true } | { valid: false; error: string } {
  for (const field of fields) {
    const value = data[field.name]
    const hasFieldValue = value !== undefined

    if (!hasFieldValue) {
      if (requireRequiredFields && field.required) {
        return { valid: false, error: `Missing required field '${field.name}'` }
      }
      continue
    }

    if (field.localizable) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          valid: false,
          error: `Field '${field.name}' is localizable and must be an object with locale keys`,
        }
      }

      const localeMap = value as Record<string, unknown>
      if (field.required) {
        const hasAnyMeaningfulLocaleValue = Object.values(localeMap).some(
          (localeValue) => !isMissingFieldValue(field, localeValue)
        )
        if (!hasAnyMeaningfulLocaleValue) {
          return { valid: false, error: `Field '${field.name}' is required` }
        }
      }

      for (const [localeKey, localeValue] of Object.entries(localeMap)) {
        if (isMissingFieldValue(field, localeValue)) {
          continue
        }
        const validation = validateFieldValueType(field, localeValue)
        if (!validation.valid) {
          return {
            valid: false,
            error: `${validation.error} (locale '${localeKey}')`,
          }
        }
      }

      continue
    }

    if (field.required && isMissingFieldValue(field, value)) {
      return { valid: false, error: `Field '${field.name}' is required` }
    }

    if (!field.required && isMissingFieldValue(field, value)) {
      continue
    }

    const validation = validateFieldValueType(field, value)
    if (!validation.valid) {
      return validation
    }
  }

  return { valid: true }
}

