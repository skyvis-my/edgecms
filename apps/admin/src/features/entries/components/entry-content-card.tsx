import { useMemo } from 'react'
import type { Control } from 'react-hook-form'
import { Controller, useWatch } from 'react-hook-form'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type {
  CollectionDefinition,
  FieldDefinition,
} from '@/features/collections/api/collections-api'
import { getFieldErrorMessage } from './entry-form-schema'
import { computeMissingLocales, ENTRY_STATUS_LABELS, ENTRY_STATUSES } from './entry-form-utils'
import { FieldRenderer } from './field-renderer'
import { LocaleSwitcher } from './locale-switcher'
import type { EntryFormValues } from './entry-form-schema'

function fieldWidthClass(field: FieldDefinition): string {
  const width = (field.options?.width as string | undefined) ?? 'half'
  return width === 'full' ? 'md:col-span-2' : 'md:col-span-1'
}

type FieldHostProps = {
  control: Control<EntryFormValues>
  dataErrors: Record<string, unknown> | undefined
  isSubmitting: boolean
  entryId?: string
  collectionId: string
  activeLocale: string
}

function EntryFieldController({
  field,
  control,
  dataErrors,
  isSubmitting,
  entryId,
  collectionId,
  activeLocale,
}: FieldHostProps & { field: FieldDefinition }) {
  return (
    <div className={fieldWidthClass(field)}>
      <Controller
        name={`data.${field.name}` as const}
        control={control}
        render={({ field: controllerField }) => (
          <FieldRenderer
            field={field}
            value={controllerField.value}
            onChange={controllerField.onChange}
            error={getFieldErrorMessage(dataErrors, field.name, activeLocale)}
            disabled={isSubmitting}
            entryId={entryId}
            collectionId={collectionId}
            activeLocale={activeLocale}
          />
        )}
      />
    </div>
  )
}

function EntryMetaFields({
  control,
  isSubmitting,
}: {
  control: Control<EntryFormValues>
  isSubmitting: boolean
}) {
  return (
    <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
      <div className='space-y-2'>
        <Label htmlFor='entry-slug'>Slug</Label>
        <Controller
          name='slug'
          control={control}
          render={({ field: controllerField }) => (
            <Input
              id='entry-slug'
              value={controllerField.value}
              onChange={controllerField.onChange}
              placeholder='entry-slug'
              disabled={isSubmitting}
            />
          )}
        />
      </div>
      <div className='space-y-2'>
        <Label htmlFor='entry-status'>Status</Label>
        <Controller
          name='status'
          control={control}
          render={({ field: controllerField }) => (
            <Select
              value={controllerField.value}
              onValueChange={controllerField.onChange}
              disabled
            >
              <SelectTrigger id='entry-status' data-testid='entry-status-trigger'>
                <SelectValue placeholder='Select status' />
              </SelectTrigger>
              <SelectContent>
                {ENTRY_STATUSES.map((status) => (
                  <SelectItem key={status} value={status}>
                    {ENTRY_STATUS_LABELS[status]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <p className='text-xs text-muted-foreground'>
          Use publishing actions to change lifecycle status.
        </p>
      </div>
    </div>
  )
}

export function EntryContentCard({
  collection,
  fields,
  control,
  dataErrors,
  isSubmitting,
  entryId,
  hasLocalizableFields,
  activeLocale,
  onLocaleChange,
}: {
  collection: CollectionDefinition
  fields: FieldDefinition[]
  control: Control<EntryFormValues>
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
  return (
    <Card>
      <CardContent className='space-y-6 p-5 sm:p-6'>
        {hasLocalizableFields && (
          <LocaleSwitcher
            locales={collection.supportedLocales}
            defaultLocale={collection.defaultLocale}
            activeLocale={activeLocale}
            onLocaleChange={onLocaleChange}
            missingLocales={missingLocales}
          />
        )}

        <EntryMetaFields control={control} isSubmitting={isSubmitting} />

        <div data-testid='entry-content-layout' className='grid grid-cols-1 gap-6 lg:grid-cols-2'>
          {fields.map((field) => (
            <EntryFieldController
              key={field.name}
              field={field}
              control={control}
              dataErrors={dataErrors}
              isSubmitting={isSubmitting}
              entryId={entryId}
              collectionId={collection.id}
              activeLocale={activeLocale}
            />
          ))}
        </div>

        {fields.length === 0 && (
          <p className='text-muted-foreground text-center py-8'>
            No fields defined for this collection.
          </p>
        )}
      </CardContent>
    </Card>
  )
}
