import { zodResolver } from '@hookform/resolvers/zod'
import { useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  type CollectionDefinition,
  useCreateCollection,
  useUpdateCollection,
} from '../api/collections-api'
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
  defaultLocale: z.string().min(1, 'Default locale is required'),
  supportedLocales: z.array(z.string()).min(1, 'At least one locale must be supported'),
})

export type CollectionFormValues = z.infer<typeof collectionFormSchema>

type CollectionFormProps = {
  collection?: CollectionDefinition
  mode: 'create' | 'edit'
}

export function CollectionForm({ collection, mode }: CollectionFormProps) {
  const navigate = useNavigate()
  const createMutation = useCreateCollection()
  const updateMutation = useUpdateCollection()

  const form = useForm<CollectionFormValues>({
    resolver: zodResolver(collectionFormSchema),
    defaultValues: collection
      ? {
          name: collection.name,
          slug: collection.slug,
          singleton: collection.singleton,
          fields: collection.fields,
          defaultLocale: collection.defaultLocale,
          supportedLocales: collection.supportedLocales,
        }
      : {
          name: '',
          slug: '',
          singleton: false,
          fields: [],
          defaultLocale: 'en',
          supportedLocales: ['en'],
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

  // Ensure default locale is always in supported locales
  const defaultLocale = watch('defaultLocale')
  const supportedLocales = watch('supportedLocales')
  useEffect(() => {
    if (defaultLocale && !supportedLocales.includes(defaultLocale)) {
      setValue('supportedLocales', [...supportedLocales, defaultLocale])
    }
  }, [defaultLocale, supportedLocales, setValue])

  const onSubmit = async (data: CollectionFormValues) => {
    try {
      if (mode === 'create') {
        await createMutation.mutateAsync(data)
        toast.success('Collection created successfully')
      } else if (collection) {
        await updateMutation.mutateAsync({ id: collection.id, input: data })
        toast.success('Collection updated successfully')
      }
      navigate({ to: '/collections' })
    } catch (error) {
      // Error is handled by the mutation's error handler
      console.error('Form submission error:', error)
    }
  }

  const toggleLocale = (locale: string) => {
    const current = supportedLocales
    if (current.includes(locale)) {
      // Don't allow removing the default locale
      if (locale === defaultLocale) {
        toast.error('Cannot remove the default locale')
        return
      }
      setValue(
        'supportedLocales',
        current.filter((l) => l !== locale)
      )
    } else {
      setValue('supportedLocales', [...current, locale])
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
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Localization</CardTitle>
          <CardDescription>Configure language support for this collection</CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          <div className='space-y-2'>
            <Label htmlFor='defaultLocale'>Default Locale</Label>
            <Select
              value={watch('defaultLocale')}
              onValueChange={(value) => setValue('defaultLocale', value)}
              disabled={isSubmitting}
            >
              <SelectTrigger id='defaultLocale'>
                <SelectValue placeholder='Select default locale' />
              </SelectTrigger>
              <SelectContent>
                {LOCALES.map((locale) => (
                  <SelectItem key={locale.value} value={locale.value}>
                    {locale.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.defaultLocale && (
              <p className='text-sm text-red-600'>{errors.defaultLocale.message}</p>
            )}
          </div>

          <div className='space-y-2'>
            <Label>Supported Locales</Label>
            <div className='grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3'>
              {LOCALES.map((locale) => (
                <div key={locale.value} className='flex items-center space-x-2'>
                  <Checkbox
                    id={`locale-${locale.value}`}
                    checked={supportedLocales.includes(locale.value)}
                    onCheckedChange={() => toggleLocale(locale.value)}
                    disabled={isSubmitting || locale.value === defaultLocale}
                  />
                  <Label
                    htmlFor={`locale-${locale.value}`}
                    className='text-sm font-normal cursor-pointer'
                  >
                    {locale.label}
                  </Label>
                </div>
              ))}
            </div>
            {errors.supportedLocales && (
              <p className='text-sm text-red-600'>{errors.supportedLocales.message}</p>
            )}
          </div>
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
          onClick={() => navigate({ to: '/collections' })}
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
