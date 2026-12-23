import { zodResolver } from '@hookform/resolvers/zod'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Control, type FieldValues, useForm, useWatch } from 'react-hook-form'
import { RollbackDialog } from '@/features/versioning/components/rollback-dialog'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import {
  useCancelSchedule,
  useCreateEntry,
  usePublishEntry,
  useSchedulePublish,
  useScheduleUnpublish,
  useUnpublishEntry,
  useUpdateEntry,
} from '../api/entries-api'
import type { Entry } from '../api/entries-api'
import { EntryContentCard } from './entry-content-card'
import { EntryFormToolbar } from './entry-form-toolbar'
import { EntryPreviewPane } from './entry-preview-pane'
import { EntrySchedulingPanel } from './entry-scheduling-panel'
import { EntryVersionTabs, type RollbackTarget } from './entry-version-tabs'
import { AutosaveConflictNote, VersionConflictBanner } from './version-conflict-banner'
import {
  buildEntryFormSchema,
  type EntryFormValues,
} from './entry-form-schema'
import {
  buildEntryFormDefaults,
  getDraftConflictWarning,
  previewLayoutClass,
} from './entry-form-utils'
import { useEntryDraftAutosave } from './use-entry-draft-autosave'
import { useEntryDraftPreview, type DraftPreviewPayload } from './use-entry-draft-preview'
import { useEntrySave } from './use-entry-save'
import { useEntryScheduling } from './use-entry-scheduling'
import { useEntrySlugSeed } from './use-entry-slug-seed'
import { useEntryVersionGuard } from './use-entry-version-guard'

type EntryFormProps = {
  collection: CollectionDefinition
  entry?: Entry
  mode: 'create' | 'edit'
  onSaved?: (entryId: string) => void
}

/**
 * Owns the whole-form subscription for live-preview streaming so the
 * EntryForm root does not re-render on every keystroke. Mounted only
 * while the preview pane is open; streams are debounced (150ms) so a
 * burst of keystrokes collapses into one postMessage with the latest
 * values (the draft payload is read via getValues() at fire time).
 */
function PreviewStreamEffect<TValues extends FieldValues>({
  control,
  onStream,
}: {
  control: Control<TValues>
  onStream: () => void
}) {
  const watchedFormValues = useWatch({ control })
  const onStreamRef = useRef(onStream)
  onStreamRef.current = onStream

  useEffect(() => {
    const timer = setTimeout(() => onStreamRef.current(), 150)
    return () => clearTimeout(timer)
  }, [watchedFormValues])

  return null
}

/** Create-mode slug seeding, hoisted into its own component so the hook's
 *  watches subscribe this leaf instead of the EntryForm root. */
function SlugSeedEffect({
  mode,
  control,
  fields,
  defaultLocale,
  setSlug,
}: Parameters<typeof useEntrySlugSeed>[0]) {
  useEntrySlugSeed({ mode, control, fields, defaultLocale, setSlug })
  return null
}

export function EntryForm({ collection, entry, mode, onSaved }: EntryFormProps) {
  const createMutation = useCreateEntry()
  const updateMutation = useUpdateEntry()
  const publishMutation = usePublishEntry()
  const unpublishMutation = useUnpublishEntry()
  const schedulePublishMutation = useSchedulePublish()
  const scheduleUnpublishMutation = useScheduleUnpublish()
  const cancelScheduleMutation = useCancelSchedule()

  const [activeLocale, setActiveLocale] = useState(collection.defaultLocale)
  const [rollbackVersion, setRollbackVersion] = useState<RollbackTarget | null>(null)

  const hasLocalizableFields = useMemo(
    () => collection.fields.some((field) => field.localizable),
    [collection.fields]
  )
  const collectionFields = useMemo(() => collection.fields, [collection.fields])
  const entryFormSchema = useMemo(
    () => buildEntryFormSchema(collection.fields),
    [collection.fields]
  )

  const form = useForm<EntryFormValues>({
    resolver: zodResolver(entryFormSchema),
    defaultValues: buildEntryFormDefaults(collection, entry),
  })

  const { control, handleSubmit, setValue, getValues, formState } = form
  const { errors, isSubmitting, isDirty } = formState

  const { currentVersionRef, hasConflict, setHasConflict } = useEntryVersionGuard({
    entryId: entry?.id,
    entryVersion: entry?.version,
    isDirty,
    onAdopt: () => {
      // R9 P1-20: reset to the fresh server values on clean adoption.
      if (entry) {
        form.reset({
          slug: entry.slug,
          status: entry.status,
          data: (entry.data as Record<string, unknown>) ?? {},
        })
      }
    },
  })

  const editableEntry = mode === 'edit' ? entry : undefined
  const autosaveConflictWarning = getDraftConflictWarning(mode, entry)

  const currentSlug = useWatch({ control, name: 'slug' })
  const watchedSlug = currentSlug
  const previewFormValues = useMemo(() => ({ slug: currentSlug }), [currentSlug])

  const setSlug = useCallback(
    (value: string) => setValue('slug', value),
    [setValue],
  )
  // Slug seeding lives in a create-only child (see SlugSeedEffect below) so
  // its title/name watches never subscribe the form root in edit mode.

  const getSlugValue = useCallback(() => getValues('slug'), [getValues])
  const getDraftPayload = useCallback(
    (): DraftPreviewPayload => {
      const currentValues = getValues()
      return {
        slug: currentValues.slug,
        status: currentValues.status,
        data: currentValues.data,
        locale: activeLocale,
        collectionSlug: collection.slug,
        updatedAt: new Date().toISOString(),
      }
    },
    [getValues, activeLocale, collection.slug],
  )

  const preview = useEntryDraftPreview({
    collectionSlug: collection.slug,
    entry,
    formValues: previewFormValues,
    getSlugValue,
    getPayload: getDraftPayload,
  })

  const {
    onSubmit,
    saveIfDirty,
    handleDiscardAndReload,
    handleForceOverwrite,
  } = useEntrySave({
    mode,
    collectionId: collection.id,
    fields: collection.fields,
    entry,
    currentVersionRef,
    setHasConflict,
    createMutation,
    updateMutation,
    form,
    onSaved,
  })

  const { isAutosaving, lastAutosavedAt } = useEntryDraftAutosave({
    enabled: Boolean(editableEntry),
    entryId: entry?.id,
    entryStatus: entry?.status,
    isDirty,
    isSubmitting,
    hasConflict,
    setHasConflict,
    currentVersionRef,
    updateMutation,
    getValues,
    resetValues: (values) => form.reset(values),
  })

  const {
    scheduledPublishAt,
    setScheduledPublishAt,
    scheduledUnpublishAt,
    setScheduledUnpublishAt,
    showScheduleControls,
    toggleScheduleControls,
    handlePublishNow,
    handleUnpublishNow,
    handleSchedulePublish,
    handleScheduleUnpublish,
    handleCancelSchedule,
  } = useEntryScheduling({
    entry,
    currentVersionRef,
    saveIfDirty,
    publishMutation,
    unpublishMutation,
    schedulePublishMutation,
    scheduleUnpublishMutation,
    cancelScheduleMutation,
  })

  return (
    <form onSubmit={handleSubmit(onSubmit)} className='min-w-0 space-y-4' data-focused={preview.showLivePreview ? undefined : ''} data-mode={mode}>
      {mode === 'create' && (
        <SlugSeedEffect
          mode={mode}
          control={control}
          fields={collectionFields}
          defaultLocale={collection.defaultLocale}
          setSlug={setSlug}
        />
      )}
      <EntryFormToolbar
        editableEntry={editableEntry}
        isDirty={isDirty}
        isSubmitting={isSubmitting}
        hasConflict={hasConflict}
        isAutosaving={isAutosaving}
        lastAutosavedAt={lastAutosavedAt}
        showLivePreview={preview.showLivePreview}
        isPublishPending={publishMutation.isPending}
        isUnpublishPending={unpublishMutation.isPending}
        onToggleLivePreview={preview.toggleLivePreview}
        onToggleSchedule={toggleScheduleControls}
        onPublish={handlePublishNow}
        onUnpublish={handleUnpublishNow}
      />

      {/* Scheduled Publishing Panel (C-07) */}
      {showScheduleControls && (
        <EntrySchedulingPanel
          entry={editableEntry}
          scheduledPublishAt={scheduledPublishAt}
          setScheduledPublishAt={setScheduledPublishAt}
          scheduledUnpublishAt={scheduledUnpublishAt}
          setScheduledUnpublishAt={setScheduledUnpublishAt}
          onSchedulePublish={handleSchedulePublish}
          onScheduleUnpublish={handleScheduleUnpublish}
          onCancelSchedule={handleCancelSchedule}
          isPublishPending={schedulePublishMutation.isPending}
          isUnpublishPending={scheduleUnpublishMutation.isPending}
          isCancelPending={cancelScheduleMutation.isPending}
        />
      )}
      <VersionConflictBanner
        visible={hasConflict}
        isSubmitting={isSubmitting}
        onDiscardAndReload={handleDiscardAndReload}
        onForceOverwrite={handleForceOverwrite}
      />
      <AutosaveConflictNote warning={autosaveConflictWarning} />

      <div className={previewLayoutClass(preview.showLivePreview)}>
        <div className='min-w-0 space-y-4'>
          <EntryVersionTabs
            editableEntry={editableEntry}
            content={
              <EntryContentCard
                collection={collection}
                fields={collectionFields}
                control={control}
                dataErrors={errors.data}
                slugError={errors.slug?.message}
                isSubmitting={isSubmitting}
                entryId={entry?.id}
                hasLocalizableFields={hasLocalizableFields}
                activeLocale={activeLocale}
                onLocaleChange={setActiveLocale}
              />
            }
            onRollbackRequest={setRollbackVersion}
          />
        </div>

        {preview.showLivePreview && (
          <PreviewStreamEffect control={control} onStream={preview.streamDraftUpdate} />
        )}

        <EntryPreviewPane
          open={preview.showLivePreview}
          panelProps={preview.panelProps}
          watchedSlug={watchedSlug}
          entry={entry}
          control={control}
          activeLocale={activeLocale}
          collection={collection}
        />
      </div>

      {editableEntry && (
        <RollbackDialog
          entryId={editableEntry.id}
          version={rollbackVersion}
          onClose={() => setRollbackVersion(null)}
        />
      )}
    </form>
  )
}
