import { useCallback, type RefObject } from 'react'
import { toast } from 'sonner'
import type { UseFormReturn } from 'react-hook-form'
import { logger } from '@/lib/logger'
import type { Entry, useCreateEntry, useUpdateEntry } from '../api/entries-api'
import { useLinkRelation, type RelationType } from '../api/relations-api'
import type { EntryFormValues } from './entry-form-schema'

type CreateMutation = ReturnType<typeof useCreateEntry>
type UpdateMutation = ReturnType<typeof useUpdateEntry>

type RelationFieldLike = {
  name: string
  type: string
  options?: Record<string, unknown> | null
}

/** R7 P1: flatten a relation field value (id, id[], or locale-keyed map). */
function collectRelationIds(value: unknown): string[] {
  if (typeof value === 'string') return value.length > 0 ? [value] : []
  if (Array.isArray(value)) return value.flatMap((item) => collectRelationIds(item))
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap((item) =>
      collectRelationIds(item)
    )
  }
  return []
}

export function useEntrySave(args: {
  mode: 'create' | 'edit'
  collectionId: string
  fields?: ReadonlyArray<RelationFieldLike>
  entry?: Entry
  currentVersionRef: RefObject<number>
  setHasConflict: (value: boolean) => void
  createMutation: CreateMutation
  updateMutation: UpdateMutation
  form: UseFormReturn<EntryFormValues>
  onSaved?: (entryId: string) => void
}) {
  const { mode, collectionId, fields, entry, currentVersionRef, setHasConflict } = args
  const { createMutation, updateMutation, form, onSaved } = args
  const linkRelationMutation = useLinkRelation()

  const saveEntryData = useCallback(
    async (formData: EntryFormValues): Promise<boolean> => {
      try {
        const path = window.location.pathname
        const snapshot = JSON.stringify(form.getValues())
        const unchanged = () => path === window.location.pathname && snapshot === JSON.stringify(form.getValues())
        if (mode === 'create') {
          const created = await createMutation.mutateAsync({
            collectionId,
            slug: formData.slug,
            data: formData.data,
          })
          // Offline queues do not return a saved entry. Stay on the draft in that case.
          if (!created?.id) return false
          // R7 P1 (MAIN parity): materialize relation rows staged during
          // creation — the picker only stages ids locally for new entries.
          let relationFailures = 0
          for (const field of fields ?? []) {
            if (field.type !== 'relation') continue
            const targetCollectionId = field.options?.targetCollectionId as string | undefined
            if (!targetCollectionId) continue
            const relationType = (field.options?.relationType as RelationType) || 'one-to-many'
            const ids = collectRelationIds(formData.data[field.name])
            for (const [index, targetEntryId] of ids.entries()) {
              try {
                await linkRelationMutation.mutateAsync({
                  sourceEntryId: created.id,
                  targetEntryId,
                  sourceCollectionId: collectionId,
                  targetCollectionId,
                  relationType,
                  fieldName: field.name,
                  sortOrder: index,
                })
              } catch {
                relationFailures++
              }
            }
          }
          toast.success(
            relationFailures > 0
              ? `Entry created, but ${relationFailures} relation(s) failed to save`
              : 'Entry created successfully'
          )
          if (unchanged()) onSaved?.(created.id)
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
          if (!updated) return false
          if (unchanged()) {
            form.reset(form.getValues(), { keepValues: true })
            onSaved?.(entry.id)
          }
          toast.success('Entry updated successfully')
        }
        return true
      } catch (error) {
        logger.error('Form submission error:', error)
        toast.error(`Failed to ${mode === 'create' ? 'create' : 'update'} entry`)
        return false
      }
    },
    [mode, collectionId, fields, entry, currentVersionRef, createMutation, updateMutation, form, onSaved, linkRelationMutation],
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
    // R9 P1-19: ratchet, then clear the banner ONLY after a successful
    // save — clearing first stranded the user on failure with no conflict
    // UI left to retry from.
    currentVersionRef.current = entry.version
    const saved = await saveIfDirty()
    if (saved) setHasConflict(false)
  }, [entry, saveIfDirty, currentVersionRef, setHasConflict])

  return { saveEntryData, onSubmit, saveIfDirty, handleDiscardAndReload, handleForceOverwrite }
}
