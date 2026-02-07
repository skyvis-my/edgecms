import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { buildUpdateEntryCommand } from '@/features/commands/command-builder'
import { DiffPreview } from '@/features/commands/components/diff-preview'
import { useDryRunCommand } from '@/features/commands/use-execute-command'
import { useCurrentTenantSlug } from '@/features/tenants/api'
import type { Entry } from '../api/entries-api'
import { useCreateEntry, useUpdateEntry } from '../api/entries-api'
import { FieldRenderer } from './field-renderer'
import { LocaleSwitcher } from './locale-switcher'

/**
 * Generate a URL-safe slug from a string
 */
function slugify(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

type EntryFormProps = {
  collection: CollectionDefinition
  entry?: Entry
  mode: 'create' | 'edit'
}

export function EntryForm({ collection, entry, mode }: EntryFormProps) {
  const navigate = useNavigate()
  const { data: tenantSlug } = useCurrentTenantSlug()
  const entriesPath = tenantSlug
    ? `/tenants/${tenantSlug}/collections/${collection.id}/entries`
    : '/admin/tenants'
  const createMutation = useCreateEntry()
  const updateMutation = useUpdateEntry()
  const dryRunMutation = useDryRunCommand()

  // Track active locale for editing
  const [activeLocale, setActiveLocale] = useState(collection.defaultLocale)

  // Preview state
  const [previewDiffs, setPreviewDiffs] = useState<
    Array<{ field: string; before: unknown; after: unknown; action: 'add' | 'update' | 'remove' }>
  >([])
  const [showPreview, setShowPreview] = useState(false)

  // Check if collection has any localizable fields
  const hasLocalizableFields = useMemo(
    () => collection.fields.some((field) => field.localizable),
    [collection.fields]
  )

  // Build dynamic schema based on collection fields
  const entryFormSchema = useMemo(() => {
    const dataShape: Record<string, z.ZodTypeAny> = {}

    for (const field of collection.fields) {
      let fieldSchema: z.ZodTypeAny

      switch (field.type) {
        case 'text':
        case 'richtext':
          fieldSchema = z.string()
          break
        case 'media':
          fieldSchema = z.union([
            z.string(),
            z.object({
              assetId: z.string().min(1),
              variant: z.string().optional(),
            }),
          ])
          break
        case 'relation': {
          // Relation fields can be string (one-to-one) or array (one-to-many, many-to-many)
          const relationType = field.options?.relationType as string | undefined
          if (relationType === 'one-to-one') {
            fieldSchema = z.string()
          } else {
            fieldSchema = z.array(z.string())
          }
          break
        }
        case 'number':
          fieldSchema = z.number()
          break
        case 'boolean':
          fieldSchema = z.boolean()
          break
        case 'date':
          fieldSchema = z.string().datetime()
          break
        case 'json':
          fieldSchema = z.unknown()
          break
        default:
          fieldSchema = z.string()
      }

      // For localizable fields, expect a locale map object
      if (field.localizable) {
        fieldSchema = z.record(z.string(), fieldSchema)
      }

      if (field.required) {
        dataShape[field.name] = fieldSchema
      } else {
        dataShape[field.name] = fieldSchema.optional().nullable()
      }
    }

    return z.object({
      slug: z.string().min(1, 'Slug is required'),
      status: z.enum(['draft', 'scheduled', 'published', 'archived']),
      data: z.object(dataShape),
    })
  }, [collection.fields])

  type EntryFormValues = z.infer<typeof entryFormSchema>

  const form = useForm<EntryFormValues>({
    resolver: zodResolver(entryFormSchema),
    defaultValues: entry
      ? {
          slug: entry.slug,
          status: entry.status,
          data: entry.data as Record<string, unknown>,
        }
      : {
          slug: '',
          status: 'draft',
          data: collection.fields.reduce(
            (acc, field) => {
              if (field.localizable) {
                // Initialize localizable fields with default locale empty value
                if (field.type === 'boolean') {
                  acc[field.name] = { [collection.defaultLocale]: false }
                } else if (field.type === 'relation') {
                  const relationType = field.options?.relationType as string | undefined
                  acc[field.name] = {
                    [collection.defaultLocale]: relationType === 'one-to-one' ? '' : [],
                  }
                } else {
                  acc[field.name] = { [collection.defaultLocale]: '' }
                }
              } else {
                // Non-localizable fields
                if (field.type === 'boolean') {
                  acc[field.name] = false
                } else if (field.type === 'relation') {
                  const relationType = field.options?.relationType as string | undefined
                  acc[field.name] = relationType === 'one-to-one' ? '' : []
                } else {
                  acc[field.name] = null
                }
              }
              return acc
            },
            {} as Record<string, unknown>
          ),
        },
  })

  const { register, control, handleSubmit, watch, setValue, formState } = form
  const { errors, isSubmitting } = formState

  // Auto-generate slug from first text field or data.title/data.name
  const data = watch('data')
  useEffect(() => {
    if (mode === 'create' && data) {
      // Try to find a title or name field
      const titleField = data.title || data.name
      if (titleField && typeof titleField === 'string') {
        setValue('slug', slugify(titleField))
      } else if (titleField && typeof titleField === 'object') {
        // Handle localizable title field
        const titleValue = (titleField as Record<string, unknown>)[collection.defaultLocale]
        if (titleValue && typeof titleValue === 'string') {
          setValue('slug', slugify(titleValue))
        }
      } else {
        // Fall back to first text field
        const firstTextField = collection.fields.find((f) => f.type === 'text')
        if (firstTextField && data[firstTextField.name]) {
          const fieldValue = data[firstTextField.name]
          if (typeof fieldValue === 'string') {
            setValue('slug', slugify(fieldValue))
          } else if (typeof fieldValue === 'object' && fieldValue !== null) {
            const localizedValue = (fieldValue as Record<string, unknown>)[collection.defaultLocale]
            if (localizedValue && typeof localizedValue === 'string') {
              setValue('slug', slugify(localizedValue))
            }
          }
        }
      }
    }
  }, [data, mode, setValue, collection.fields, collection.defaultLocale])

  // Detect missing translations
  const missingLocales = useMemo(() => {
    if (!data || !hasLocalizableFields) return {}

    const missing: Record<string, string[]> = {}

    for (const locale of collection.supportedLocales) {
      const missingFields: string[] = []

      for (const field of collection.fields) {
        if (field.localizable && field.required) {
          const fieldValue = data[field.name]
          if (
            !fieldValue ||
            typeof fieldValue !== 'object' ||
            !(fieldValue as Record<string, unknown>)[locale]
          ) {
            missingFields.push(field.name)
          }
        }
      }

      if (missingFields.length > 0) {
        missing[locale] = missingFields
      }
    }

    return missing
  }, [data, collection.fields, collection.supportedLocales, hasLocalizableFields])

  const onSubmit = async (formData: EntryFormValues) => {
    try {
      if (mode === 'create') {
        await createMutation.mutateAsync({
          collectionId: collection.id,
          slug: formData.slug,
          status: formData.status,
          data: formData.data,
        })
        toast.success('Entry created successfully')
      } else if (entry) {
        await updateMutation.mutateAsync({
          id: entry.id,
          input: {
            slug: formData.slug,
            status: formData.status,
            data: formData.data,
          },
          optimisticVersion: entry.version,
        })
        toast.success('Entry updated successfully')
      }
      navigate({
        to: entriesPath,
      })
    } catch (error) {
      console.error('Form submission error:', error)
      toast.error(`Failed to ${mode === 'create' ? 'create' : 'update'} entry`)
    }
  }

  /**
   * Preview changes before saving (edit mode only)
   */
  const handlePreviewChanges = async () => {
    if (!entry) return

    const formData = form.getValues()
    const command = buildUpdateEntryCommand(
      entry.id,
      formData.data,
      formData.slug,
      formData.status,
      entry.version
    )

    try {
      const diffs = await dryRunMutation.mutateAsync(command)
      setPreviewDiffs(diffs)
      setShowPreview(true)
    } catch (error) {
      console.error('Preview error:', error)
    }
  }

  /**
   * Confirm and save from preview dialog
   */
  const handleConfirmSave = async () => {
    setShowPreview(false)
    await handleSubmit(onSubmit)()
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className='space-y-6'>
      <Card>
        <CardHeader>
          <CardTitle>
            Entry Information
            {mode === 'edit' && entry && (
              <Badge variant='outline' className='ml-3'>
                Version {entry.version}
              </Badge>
            )}
          </CardTitle>
          <CardDescription>Manage entry metadata and status</CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <div className='grid grid-cols-1 md:grid-cols-2 gap-4'>
            <div className='space-y-2'>
              <Label htmlFor='slug'>Slug</Label>
              <Input
                {...register('slug')}
                id='slug'
                placeholder='entry-slug'
                disabled={isSubmitting}
              />
              {errors.slug && <p className='text-sm text-red-600'>{errors.slug.message}</p>}
            </div>

            <div className='space-y-2'>
              <Label htmlFor='status'>Status</Label>
              <Controller
                name='status'
                control={control}
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={isSubmitting}
                  >
                    <SelectTrigger id='status'>
                      <SelectValue placeholder='Select status' />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='draft'>Draft</SelectItem>
                      <SelectItem value='published'>Published</SelectItem>
                      <SelectItem value='scheduled'>Scheduled</SelectItem>
                      <SelectItem value='archived'>Archived</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
              {errors.status && <p className='text-sm text-red-600'>{errors.status.message}</p>}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Content</CardTitle>
          <CardDescription>Fill in the entry fields</CardDescription>
        </CardHeader>
        <CardContent className='space-y-6'>
          {hasLocalizableFields && (
            <LocaleSwitcher
              locales={collection.supportedLocales}
              defaultLocale={collection.defaultLocale}
              activeLocale={activeLocale}
              onLocaleChange={setActiveLocale}
              missingLocales={missingLocales}
            />
          )}

          {collection.fields.map((field) => (
            <Controller
              key={field.name}
              name={`data.${field.name}` as const}
              control={control}
              render={({ field: controllerField }) => (
                <FieldRenderer
                  field={field}
                  value={controllerField.value}
                  onChange={controllerField.onChange}
                  error={errors.data?.[field.name]?.message as string | undefined}
                  disabled={isSubmitting}
                  entryId={entry?.id}
                  collectionId={collection.id}
                  activeLocale={activeLocale}
                />
              )}
            />
          ))}

          {collection.fields.length === 0 && (
            <p className='text-muted-foreground text-center py-8'>
              No fields defined for this collection.
            </p>
          )}
        </CardContent>
      </Card>

      <div className='flex justify-end gap-3'>
        <Button
          type='button'
          variant='outline'
          onClick={() =>
            navigate({
              to: entriesPath,
            })
          }
          disabled={isSubmitting}
        >
          Cancel
        </Button>
        {mode === 'edit' && (
          <Button
            type='button'
            variant='secondary'
            onClick={handlePreviewChanges}
            disabled={isSubmitting || dryRunMutation.isPending}
          >
            {dryRunMutation.isPending ? 'Loading Preview...' : 'Preview Changes'}
          </Button>
        )}
        <Button type='submit' disabled={isSubmitting}>
          {isSubmitting ? 'Saving...' : mode === 'create' ? 'Create Entry' : 'Update Entry'}
        </Button>
      </div>

      {/* Diff preview dialog */}
      <DiffPreview
        diffs={previewDiffs}
        open={showPreview}
        onClose={() => setShowPreview(false)}
        onConfirm={handleConfirmSave}
      />
    </form>
  )
}
