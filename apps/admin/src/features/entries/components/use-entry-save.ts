import { useCallback, type RefObject } from 'react'
import { toast } from 'sonner'
import type { UseFormReturn } from 'react-hook-form'
import { logger } from '@/lib/logger'
import type { Entry, useCreateEntry, useUpdateEntry } from '../api/entries-api'
import type { EntryFormValues } from './entry-form-schema'

type CreateMutation = ReturnType<typeof useCreateEntry>
type UpdateMutation = ReturnType<typeof useUpdateEntry>

export function useEntrySave(args: {
  mode: 'create' | 'edit'
  collectionId: string
  entry?: Entry
  currentVersionRef: RefObject<number>
  setHasConflict: (value: boolean) => void
  createMutation: CreateMutation
  updateMutation: UpdateMutation
  form: UseFormReturn<EntryFormValues>
  onSaved?: (slug: string) => void
}) {
  const { mode, collectionId, entry, currentVersionRef, setHasConflict } = args
  const { createMutation, updateMutation, form, onSaved } = args

  const saveEntryData = useCallback(
    async (formData: EntryFormValues): Promise<boolean> => {
      try {
        if (mode === 'create') {
          await createMutation.mutateAsync({
            collectionId,
            slug: formData.slug,
            data: formData.data,
          })
          toast.success('Entry created successfully')
        } else if (entry) {
          const updated = await updateMutation.mutateAsync({
            id: entry.id,
            input: {
              slug: formData.slug,
              data: formData.data,
            },
            optimisticVersion: currentVersionRef.current,
          })
          if (updated?.version) {
            currentVersionRef.current = updated.version
          }
          toast.success('Entry updated successfully')
        }
        if (onSaved) {
          onSaved(formData.slug)
        }
        return true
      } catch (error) {
        logger.error('Form submission error:', error)
        toast.error(`Failed to ${mode === 'create' ? 'create' : 'update'} entry`)
        return false
      }
    },
    [mode, collectionId, entry, currentVersionRef, createMutation, updateMutation, onSaved],
  )

  const onSubmit = useCallback(
    async (formData: EntryFormValues) => {
      await saveEntryData(formData)
    },
    [saveEntryData],
  )

  const saveIfDirty = useCallback(async (): Promise<boolean> => {
    if (!form.formState.isDirty) return true

    let saved = false
    await form.handleSubmit(async (formData) => {
      saved = await saveEntryData(formData)
    })()
    return saved
  }, [form, saveEntryData])

  const handleDiscardAndReload = useCallback(() => {
    if (!entry) return
    currentVersionRef.current = entry.version
    form.reset({
      slug: entry.slug,
      status: entry.status,
      data: (entry.data as Record<string, unknown>) ?? {},
    })
    setHasConflict(false)
    toast.info('Local changes discarded and server version reloaded')
  }, [entry, form, currentVersionRef, setHasConflict])

  const handleForceOverwrite = useCallback(async () => {
    if (!entry) return
    currentVersionRef.current = entry.version
    setHasConflict(false)
    await form.handleSubmit(onSubmit)()
  }, [entry, form, onSubmit, currentVersionRef, setHasConflict])

  return { saveEntryData, onSubmit, saveIfDirty, handleDiscardAndReload, handleForceOverwrite }
}
