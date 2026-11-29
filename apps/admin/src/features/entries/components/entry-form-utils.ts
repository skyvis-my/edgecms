import type {
  CollectionDefinition,
  FieldDefinition,
} from '@/features/collections/api/collections-api'
import type { Entry, EntryStatus } from '../api/entries-api'
import {
  buildInitialEntryData,
  getAutosaveConflictWarning,
  type EntryFormValues,
} from './entry-form-schema'

export const ENTRY_STATUSES = ['draft', 'published', 'scheduled', 'archived'] as const satisfies EntryStatus[]

export const ENTRY_STATUS_LABELS = {
  draft: 'Draft',
  published: 'Published',
  scheduled: 'Scheduled',
  archived: 'Archived',
} satisfies Record<EntryStatus, string>

export function formatToDatetimeLocal(dateStr?: string | null): string {
  if (!dateStr) return ''
  const date = new Date(dateStr)
  if (isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function buildEntryFormDefaults(
  collection: CollectionDefinition,
  entry?: Entry,
): EntryFormValues {
  if (entry) {
    return {
      slug: entry.slug,
      status: entry.status,
      data: entry.data as Record<string, unknown>,
    }
  }

  return {
    slug: '',
    status: 'draft',
    data: buildInitialEntryData(collection),
  }
}

export function getDraftConflictWarning(
  mode: 'create' | 'edit',
  entry?: Entry,
): string | undefined {
  if (mode !== 'edit' || !entry?.serverDraftVersion) return undefined

  return getAutosaveConflictWarning({
    localVersion: entry.version,
    remoteVersion: entry.serverDraftVersion,
  })
}

export function resolveEntryLabel(watchedSlug?: string, entrySlug?: string): string {
  return watchedSlug || entrySlug || 'New entry'
}

export function previewLayoutClass(showLivePreview: boolean): string {
  return showLivePreview ? 'grid grid-cols-1 xl:grid-cols-2 gap-6 items-start' : 'space-y-4'
}

function readLocalisedText(
  value: Record<string, unknown>,
  locale: string,
): string | undefined {
  const localized = value[locale]
  return localized && typeof localized === 'string' ? localized : undefined
}

export function resolveSlugSeed(args: {
  titleCandidate: unknown
  nameCandidate: unknown
  firstTextFieldValue: unknown
  defaultLocale: string
}): string | undefined {
  const { defaultLocale } = args
  const titleField = args.titleCandidate ?? args.nameCandidate

  if (titleField && typeof titleField === 'string') return titleField
  if (titleField && typeof titleField === 'object') {
    return readLocalisedText(titleField as Record<string, unknown>, defaultLocale)
  }

  const firstText = args.firstTextFieldValue
  if (typeof firstText === 'string') return firstText
  if (firstText && typeof firstText === 'object') {
    return readLocalisedText(firstText as Record<string, unknown>, defaultLocale)
  }

  return undefined
}

function isMissingForLocale(
  field: FieldDefinition,
  data: Record<string, unknown>,
  locale: string,
): boolean {
  if (!field.localizable || !field.required) return false

  const fieldValue = data[field.name]
  if (!fieldValue || typeof fieldValue !== 'object') return true

  return !(fieldValue as Record<string, unknown>)[locale]
}

export function computeMissingLocales(args: {
  data: Record<string, unknown> | undefined
  fields: FieldDefinition[]
  supportedLocales: string[]
  hasLocalizableFields: boolean
}): Record<string, string[]> {
  const { data, fields, supportedLocales, hasLocalizableFields } = args
  if (!data || !hasLocalizableFields) return {}

  const missing: Record<string, string[]> = {}
  for (const locale of supportedLocales) {
    const missingFields = fields
      .filter((field) => isMissingForLocale(field, data, locale))
      .map((field) => field.name)
    if (missingFields.length > 0) missing[locale] = missingFields
  }

  return missing
}

export type ScheduledDateResult =
  | { ok: true; isoDate: string }
  | { ok: false; message: string }

export function validateScheduledDate(
  value: string,
  action: 'publish' | 'unpublish',
): ScheduledDateResult {
  const date = new Date(value)
  if (isNaN(date.getTime())) {
    return { ok: false, message: `Please select a valid ${action} date and time` }
  }
  if (date.getTime() <= Date.now()) {
    return { ok: false, message: `Scheduled ${action} date must be in the future` }
  }
  return { ok: true, isoDate: date.toISOString() }
}
