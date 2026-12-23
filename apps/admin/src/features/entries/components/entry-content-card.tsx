import { fieldVariant, groupEditorFields } from '@edgecms/schemas/editor'
import { ChevronRight } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef } from 'react'
import type { Control } from 'react-hook-form'
import { Controller, useWatch } from 'react-hook-form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type {
  CollectionDefinition,
  FieldDefinition,
} from '@/features/collections/api/collections-api'
import { getFieldErrorMessage } from './entry-form-schema'
import { computeMissingLocales } from './entry-form-utils'
import { FieldRenderer } from './field-renderer'
import { LocaleSwitcher } from './locale-switcher'
import type { EntryFormValues } from './entry-form-schema'

export function EntryContentCard({
  collection,
  fields,
  control,
  dataErrors,
  slugError,
  isSubmitting,
  entryId,
  hasLocalizableFields,
  activeLocale,
  onLocaleChange,
}: {
  collection: CollectionDefinition
  fields: FieldDefinition[]
  control: Control<EntryFormValues>
  slugError?: string
  dataErrors: Record<string, unknown> | undefined
  isSubmitting: boolean
  entryId?: string
  hasLocalizableFields: boolean
  activeLocale: string
  onLocaleChange: (locale: string) => void
}) {
  // Missing-translation scan lives here (W4-05R parity): this card owns the
  // `data` watch so keystrokes re-render the switcher subtree, not EntryForm.
  const data = useWatch({ control, name: 'data' })
  const missingLocales = useMemo(
    () =>
      computeMissingLocales({
        data,
        fields,
        supportedLocales: collection.supportedLocales,
        hasLocalizableFields,
      }),
    [data, fields, collection.supportedLocales, hasLocalizableFields]
  )
  const { title, main, details } = useMemo(() => groupEditorFields(fields), [fields])
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const invalidDetails = !!slugError || details.some(field => getFieldErrorMessage(dataErrors, field.name, activeLocale))
  useLayoutEffect(() => {
    if (invalidDetails && detailsRef.current) detailsRef.current.open = true
  }, [invalidDetails, dataErrors, slugError])

  function renderField(field: FieldDefinition) {
    const variant = fieldVariant(field, title)
    const half = !variant && field.options?.width === 'half'
    return (
      <div key={field.name} className={half ? 'min-w-0' : 'min-w-0 @2xl/fields:col-span-2'}>
        <Controller
          name={`data.${field.name}` as const}
          control={control}
          render={({ field: input }) => (
            <FieldRenderer
              field={field}
              variant={variant}
              value={input.value}
              onChange={input.onChange}
              error={getFieldErrorMessage(dataErrors, field.name, activeLocale)}
              disabled={isSubmitting}
              entryId={entryId}
              collectionId={collection.id}
              collectionSlug={collection.slug}
              activeLocale={activeLocale}
            />
          )}
        />
      </div>
    )
  }

  return (
    <div className='@container/fields min-w-0 space-y-3 py-2'>
      {hasLocalizableFields && (
        <LocaleSwitcher
          locales={collection.supportedLocales}
          defaultLocale={collection.defaultLocale}
          activeLocale={activeLocale}
          onLocaleChange={onLocaleChange}
          missingLocales={missingLocales}
        />
      )}
      <div data-testid='entry-content-layout' className='grid grid-cols-1 gap-3 @2xl/fields:grid-cols-2'>
        {main.map(renderField)}
      </div>
      {!fields.length && <p className='text-muted-foreground'>No fields defined for this collection.</p>}
      <details ref={detailsRef} className='group/details'>
        <summary className='flex min-h-10 w-fit cursor-pointer list-none items-center gap-1 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden'>
            <ChevronRight aria-hidden className='size-4 transition-transform group-open/details:rotate-90 motion-reduce:transition-none' />
            Entry details
          </summary>
        <div className='grid grid-cols-1 gap-5 pt-3 @2xl/fields:grid-cols-2'>
          <div className='space-y-2 @2xl/fields:col-span-2'>
            <Label htmlFor='entry-slug'>Slug</Label>
            <Controller
              name='slug'
              control={control}
              render={({ field }) => (
                <Input {...field} id='entry-slug' disabled={isSubmitting} aria-required
                  aria-invalid={!!slugError} aria-describedby={slugError ? 'entry-slug-error' : undefined} />
              )}
            />
            {slugError && <p id='entry-slug-error' role='alert' className='text-sm text-destructive'>{slugError}</p>}
          </div>
          {details.map(renderField)}
        </div>
      </details>
    </div>
  )
}
