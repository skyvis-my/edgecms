import { useEffect, useRef, useState, type RefObject } from 'react'
import { logger } from '@/lib/logger'
import { ApiClientError } from '@/lib/api-error'
import type { useUpdateEntry } from '../api/entries-api'
import type { EntryFormValues } from './entry-form-schema'

type UpdateMutation = ReturnType<typeof useUpdateEntry>

const AUTOSAVE_INTERVAL_MS = 30_000

type AutosaveState = {
  entryId?: string
  entryStatus?: string
  isDirty: boolean
  isSubmitting: boolean
  isAutosaving: boolean
  hasConflict: boolean
  currentVersionRef: RefObject<number>
  updateMutation: UpdateMutation
  getValues: () => EntryFormValues
  resetValues: (values: EntryFormValues) => void
  setHasConflict?: (value: boolean) => void
  setIsAutosaving: (value: boolean) => void
  setLastAutosavedAt: (value: Date) => void
}

function canAutosave(state: AutosaveState): boolean {
  return (
    state.isDirty &&
    !state.isSubmitting &&
    !state.isAutosaving &&
    !state.hasConflict &&
    Boolean(state.entryId) &&
    // R38 P2: draft-only autosave (SAAS parity) — never mutate a live
    // published/scheduled row without an explicit save.
    state.entryStatus === 'draft'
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
    // R9 P1-22 (SAAS acknowledge parity): server-side recompute of the
    // snapshot the server saved (slug/data), then adopt latest form values
    // so keystrokes typed during the request are never discarded.
    const savedValues = { ...values, slug: updated?.slug ?? values.slug, data: updated?.data ?? values.data }
    const latest = state.getValues()
    state.resetValues(savedValues)
    if (JSON.stringify(latest) !== JSON.stringify(values)) {
      state.resetValues(latest)
    }
  } catch (err) {
    // R8 P2: latch the conflict on 409 so the interval stops hammering a
    // stale optimisticVersion every 30s (the version guard only trips on
    // a refetch advancing entryVersion, which a failed autosave never
    // triggers). The form's conflict UI owns resolution.
    if (err instanceof ApiClientError && err.status === 409) {
      state.setHasConflict?.(true)
    }
    logger.warn('Draft background autosave failed:', err)
  } finally {
    state.setIsAutosaving(false)
  }
}

export function useEntryDraftAutosave(args: {
  enabled: boolean
  entryId?: string
  entryStatus?: string
  isDirty: boolean
  isSubmitting: boolean
  hasConflict: boolean
  setHasConflict?: (value: boolean) => void
  currentVersionRef: RefObject<number>
  updateMutation: UpdateMutation
  getValues: () => EntryFormValues
  resetValues: (values: EntryFormValues) => void
}) {
  const { enabled, entryId, entryStatus, isDirty, isSubmitting, hasConflict, setHasConflict } = args
  const { currentVersionRef, updateMutation, getValues, resetValues } = args

  const [lastAutosavedAt, setLastAutosavedAt] = useState<Date | null>(null)
  const [isAutosaving, setIsAutosaving] = useState(false)

  const readState = (): AutosaveState => ({
    entryId,
    entryStatus,
    isDirty,
    isSubmitting,
    isAutosaving,
    hasConflict,
    currentVersionRef,
    updateMutation,
    getValues,
    resetValues,
    setHasConflict,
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
