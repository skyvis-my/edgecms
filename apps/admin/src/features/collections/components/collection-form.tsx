import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  type CollectionDefinition,
  useCreateCollection,
  useUpdateCollection,
} from '../api/collections-api'
import { useCurrentTenantSlug, useTenant } from '@/features/tenants/api'
import { triggerSync } from '@/features/sync/sync-scheduler'
import { FieldEditor } from './field-editor'

/**
 * Generate a URL-safe slug from a string
 */
function slugify(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '') // Remove special chars
    .replace(/[\s_-]+/g, '-') // Replace spaces/underscores with hyphens
    .replace(/^-+|-+$/g, '') // Remove leading/trailing hyphens
}

/**
 * Common locales for the selector
 */
const LOCALES = [
  { value: 'en', label: 'English' },
  { value: 'fr', label: 'French' },
  { value: 'es', label: 'Spanish' },
  { value: 'de', label: 'German' },
  { value: 'ja', label: 'Japanese' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ko', label: 'Korean' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'it', label: 'Italian' },
  { value: 'nl', label: 'Dutch' },
  { value: 'ru', label: 'Russian' },
  { value: 'ar', label: 'Arabic' },
]

const collectionFormSchema = z.object({
  name: z.string().min(1, 'Collection name is required'),
  slug: z.string().min(1, 'Slug is required'),
  singleton: z.boolean(),
  fields: z.array(
    z.object({
      name: z.string().min(1, 'Field name is required'),
      type: z.enum(['text', 'richtext', 'number', 'boolean', 'date', 'media', 'relation', 'json']),
      required: z.boolean(),
      localizable: z.boolean(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
  ),
})

export type CollectionFormValues = z.infer<typeof collectionFormSchema>

type CollectionFormProps = {
  collection?: CollectionDefinition
  mode: 'create' | 'edit'
  createSingleton?: boolean
}

export function CollectionForm({ collection, mode, createSingleton = false }: CollectionFormProps) {
  const navigate = useNavigate()
  const createMutation = useCreateCollection()
  const updateMutation = useUpdateCollection()
  const { data: activeTenantSlug } = useCurrentTenantSlug()
  const collectionsPath = activeTenantSlug
    ? `/tenants/${activeTenantSlug}/collections`
    : '/admin/tenants'
  const { data: activeTenant } = useTenant(activeTenantSlug ?? '')
  const localeOptions = (activeTenant?.localeCatalog?.length
    ? activeTenant.localeCatalog
    : LOCALES.map((locale) => locale.value)
  ).map((locale) => ({
    value: locale,
    label: LOCALES.find((item) => item.value === locale)?.label ?? locale.toUpperCase(),
  }))

  const form = useForm<CollectionFormValues>({
    resolver: zodResolver(collectionFormSchema),
    defaultValues: collection
      ? {
          name: collection.name,
          slug: collection.slug,
          singleton: collection.singleton,
          fields: collection.fields,
        }
      : {
          name: '',
          slug: '',
          singleton: createSingleton,
          fields: [],
        },
  })

  const { register, control, handleSubmit, watch, setValue, formState } = form
  const { errors, isSubmitting } = formState

  // Auto-generate slug from name
  const name = watch('name')
  useEffect(() => {
    if (mode === 'create' && name) {
      setValue('slug', slugify(name))
    }
  }, [name, mode, setValue])

  const onSubmit = async (data: CollectionFormValues) => {
    const supportedLocales = localeOptions.map((locale) => locale.value)
    const defaultLocale =
      supportedLocales[0] ??
      collection?.defaultLocale ??
      activeTenant?.localeCatalog?.[0] ??
      'en'
    const payload = {
      ...data,
      defaultLocale,
      supportedLocales: supportedLocales.length ? supportedLocales : ['en'],
    }

    try {
      if (mode === 'create') {
        await createMutation.mutateAsync(payload)
        toast.success('Collection created successfully')
      } else if (collection) {
        await updateMutation.mutateAsync({ id: collection.id, input: payload })
        toast.success('Collection updated successfully')
      }
      if (navigator.onLine) {
        void triggerSync().catch((syncError) => {
          console.error('Failed to trigger sync after collection submit:', syncError)
        })
      }
      navigate({ to: collectionsPath })
    } catch (error) {
      // Error is handled by the mutation's error handler
      console.error('Form submission error:', error)
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className='space-y-6'>
      <Card>
        <CardHeader>
          <CardTitle>Basic Information</CardTitle>
          <CardDescription>Define the collection name and type</CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <div className='grid grid-cols-1 md:grid-cols-2 gap-4'>
            <div className='space-y-2'>
              <Label htmlFor='name'>Collection Name</Label>
              <Input
                {...register('name')}
                id='name'
                placeholder='e.g., Blog Posts, Products'
                disabled={isSubmitting}
              />
              {errors.name && <p className='text-sm text-red-600'>{errors.name.message}</p>}
            </div>

            <div className='space-y-2'>
              <Label htmlFor='slug'>Slug</Label>
              <Input
                {...register('slug')}
                id='slug'
                placeholder='Auto-generated from name'
                disabled={isSubmitting}
              />
              {errors.slug && <p className='text-sm text-red-600'>{errors.slug.message}</p>}
              <p className='text-xs text-muted-foreground'>
                Used in API endpoints: /api/content/{watch('slug')}
              </p>
            </div>
          </div>

          {mode === 'edit' && (
            <div className='flex items-center space-x-2'>
              <Switch
                id='singleton'
                checked={watch('singleton')}
                onCheckedChange={(checked) => setValue('singleton', checked)}
                disabled={isSubmitting}
              />
              <div className='space-y-0.5'>
                <Label htmlFor='singleton' className='cursor-pointer font-normal'>
                  Singleton Collection
                </Label>
                <p className='text-xs text-muted-foreground'>
                  Enable this for single-entry collections like site settings or homepage content
                </p>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Fields</CardTitle>
          <CardDescription>Define the structure of your content entries</CardDescription>
        </CardHeader>
        <CardContent>
          <FieldEditor control={control} />
        </CardContent>
      </Card>

      <div className='flex justify-end gap-3'>
        <Button
          type='button'
          variant='outline'
          onClick={() => navigate({ to: collectionsPath })}
          disabled={isSubmitting}
        >
          Cancel
        </Button>
        <Button type='submit' disabled={isSubmitting}>
          {isSubmitting
            ? 'Saving...'
            : mode === 'create'
              ? 'Create Collection'
              : 'Update Collection'}
        </Button>
      </div>
    </form>
  )
}
