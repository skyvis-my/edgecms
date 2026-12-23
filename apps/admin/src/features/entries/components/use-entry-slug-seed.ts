import { useEffect, useMemo, useRef } from 'react'
import { useWatch, type Control } from 'react-hook-form'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
import { slugify } from '@/lib/slugify'
import type { EntryFormValues } from './entry-form-schema'
import { resolveSlugSeed } from './entry-form-utils'

export function useEntrySlugSeed(args: {
  mode: 'create' | 'edit'
  control: Control<EntryFormValues>
  fields: FieldDefinition[]
  defaultLocale: string
  setSlug: (value: string) => void
}) {
  const { mode, control, fields, defaultLocale, setSlug } = args

  const currentSlug = useWatch({ control, name: 'slug' })
  const titleCandidate = useWatch({ control, name: 'data.title' })
  const nameCandidate = useWatch({ control, name: 'data.name' })
  const firstTextFieldName = useMemo(
    () => fields.find((field) => field.type === 'text')?.name,
    [fields],
  )
  const firstTextFieldValue = useWatch({
    control,
    name: firstTextFieldName ? (`data.${firstTextFieldName}` as const) : ('data' as const),
  })

  const generated = useRef('')
  useEffect(() => {
    if (mode !== 'create' || (currentSlug ?? '') !== generated.current) return

    const seed = resolveSlugSeed({
      titleCandidate,
      nameCandidate,
      firstTextFieldValue,
      defaultLocale,
    })
    generated.current = slugify(seed ?? '')
    if (generated.current !== currentSlug) setSlug(generated.current)
  }, [
    mode,
    currentSlug,
    titleCandidate,
    nameCandidate,
    firstTextFieldValue,
    setSlug,
    defaultLocale,
  ])
}
