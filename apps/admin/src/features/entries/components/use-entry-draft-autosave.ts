import { useEffect, useRef, useState, type RefObject } from 'react'
import { logger } from '@/lib/logger'
import type { useUpdateEntry } from '../api/entries-api'
import type { EntryFormValues } from './entry-form-schema'

type UpdateMutation = ReturnType<typeof useUpdateEntry>

const AUTOSAVE_INTERVAL_MS = 30_000

type AutosaveState = {
  entryId?: string
  isDirty: boolean
  isSubmitting: boolean
  isAutosaving: boolean
  hasConflict: boolean
  currentVersionRef: RefObject<number>
  updateMutation: UpdateMutation
  getValues: () => EntryFormValues
  resetValues: (values: EntryFormValues) => void
  setIsAutosaving: (value: boolean) => void
  setLastAutosavedAt: (value: Date) => void
}

function canAutosave(state: AutosaveState): boolean {
  return (
    state.isDirty &&
    !state.isSubmitting &&
    !state.isAutosaving &&
    !state.hasConflict &&
    Boolean(state.entryId)
  )
}

async function saveDraftSnapshot(state: AutosaveState): Promise<void> {
  const values = state.getValues()
  const entryId = state.entryId
  if (!entryId) return

  try {
    state.setIsAutosaving(true)
    const updated = await state.updateMutation.mutateAsync({
      id: entryId,
      input: {
        slug: values.slug,
        data: values.data,
      },
      optimisticVersion: state.currentVersionRef.current,
    })
    if (updated?.version) {
      state.currentVersionRef.current = updated.version
    }
    state.setLastAutosavedAt(new Date())
    state.resetValues(values)
  } catch (err) {
    logger.warn('Draft background autosave failed:', err)
  } finally {
    state.setIsAutosaving(false)
  }
}

export function useEntryDraftAutosave(args: {
  enabled: boolean
  entryId?: string
  isDirty: boolean
  isSubmitting: boolean
  hasConflict: boolean
  currentVersionRef: RefObject<number>
  updateMutation: UpdateMutation
  getValues: () => EntryFormValues
  resetValues: (values: EntryFormValues) => void
}) {
  const { enabled, entryId, isDirty, isSubmitting, hasConflict } = args
  const { currentVersionRef, updateMutation, getValues, resetValues } = args

  const [lastAutosavedAt, setLastAutosavedAt] = useState<Date | null>(null)
  const [isAutosaving, setIsAutosaving] = useState(false)

  const readState = (): AutosaveState => ({
    entryId,
    isDirty,
    isSubmitting,
    isAutosaving,
    hasConflict,
    currentVersionRef,
    updateMutation,
    getValues,
    resetValues,
    setIsAutosaving,
    setLastAutosavedAt,
  })

  const stateRef = useRef<AutosaveState>(readState())
  useEffect(() => {
    stateRef.current = readState()
  })

  useEffect(() => {
    if (!enabled || !entryId) return

    const interval = setInterval(() => {
      if (canAutosave(stateRef.current)) {
        void saveDraftSnapshot(stateRef.current)
      }
    }, AUTOSAVE_INTERVAL_MS)

    return () => clearInterval(interval)
  }, [enabled, entryId])

  return { isAutosaving, lastAutosavedAt }
}
