import type { AllFieldType } from './editor'

export type ArrayItemSubfield = {
  name: string
  type: AllFieldType
  required?: boolean
}

export function getLocaleValue(
  value: unknown,
  localizable: boolean,
  activeLocale?: string,
): unknown {
  if (!localizable || !activeLocale) return value
  if (!value || typeof value !== 'object') return ''
  return (value as Record<string, unknown>)[activeLocale] ?? ''
}

export function parseArrayValue(
  raw: string,
  type: string,
): unknown[] {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (type === 'number') {
    return lines
      .map((line) => Number(line))
      .filter((v) => Number.isFinite(v))
  }

  if (type === 'boolean') {
    return lines
      .map((line) => line.toLowerCase())
      .filter((line) => line === 'true' || line === 'false')
      .map((line) => line === 'true')
  }

  return lines
}

export function arrayValueAsText(currentValue: unknown): string {
  if (!Array.isArray(currentValue)) return ''
  return currentValue.map((item) => String(item ?? '')).join('\n')
}

export function buildArrayItemDefault(
  itemSubfields: ArrayItemSubfield[],
): Record<string, unknown> {
  const initial: Record<string, unknown> = {}
  for (const itemField of itemSubfields) {
    if (itemField.type === 'boolean') {
      initial[itemField.name] = false
      continue
    }
    initial[itemField.name] = null
  }
  return initial
}

export function toDisplayString(value: unknown): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(toDisplayString).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .map(toDisplayString)
      .filter(Boolean)
      .join(' ')
  }
  return String(value)
}

type EditorField = {
  name: string
  type: string
  required?: boolean
  localizable?: boolean
  options?: Record<string, unknown>
}
type EntrySummary = { slug: string; status: string; data?: Record<string, unknown> }

export function titleFieldFor<T extends EditorField>(fields: readonly T[], simple = true): T | undefined {
  const named = fields.find(field => field.type === 'text' && /^(title|headline|name)$/i.test(field.name))
  const only = fields.length === 1 ? fields[0] : undefined
  return named ?? (simple && only?.type === 'text' ? only : undefined)
}

export function isBodyText(field: EditorField): boolean {
  return field.type === 'text' && /^(body|story|content|description|answer|article)$/i.test(field.name)
}

export function fieldVariant(field: EditorField, title: EditorField | undefined): 'title' | 'body' | undefined {
  if (field === title) return 'title'
  if (field.type === 'richtext' || field.type === 'markdown' || isBodyText(field)) return 'body'
}

export function entryLabel(entry: EntrySummary, primary: EditorField | undefined): string {
  return (primary && toDisplayString(entry.data?.[primary.name]).trim()) || entry.slug
}

export function entrySearchText(entry: EntrySummary, fields: readonly EditorField[]): string {
  return [entry.slug, entry.status, ...fields.map(field => toDisplayString(entry.data?.[field.name]))]
    .filter(Boolean).join(' ')
}

const metadataTypes = new Set(['date', 'boolean', 'select', 'email', 'color', 'url', 'number'])

export function groupEditorFields<T extends EditorField>(
  fields: readonly T[],
  { collapseMetadata = true, singleTextTitle = true } = {},
) {
  const title = titleFieldFor(fields, singleTextTitle)
  const main: T[] = title ? [title] : []
  const details: T[] = []
  for (const field of fields) {
    if (field === title) continue
    if (collapseMetadata && !field.required && !field.localizable &&
        field.options?.width !== 'full' && metadataTypes.has(field.type)) {
      details.push(field)
    } else {
      main.push(field)
    }
  }
  // A metadata-only collection still needs a visible editing surface.
  return main.length ? { title, main, details } : { title, main: details, details: [] }
}
