import { zodResolver } from '@hookform/resolvers/zod'
import { useCallback, useMemo, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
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
  computeMissingLocales,
  getDraftConflictWarning,
  previewLayoutClass,
  resolveEntryLabel,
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
  onSaved?: (slug: string) => void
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

  const { control, handleSubmit, watch, setValue, getValues, formState } = form
  const { errors, isSubmitting, isDirty } = formState

  const { currentVersionRef, hasConflict, setHasConflict } = useEntryVersionGuard({
    entryId: entry?.id,
    entryVersion: entry?.version,
    isDirty,
  })

  const editableEntry = mode === 'edit' ? entry : undefined
  const autosaveConflictWarning = getDraftConflictWarning(mode, entry)

  const watchedFormValues = useWatch({ control })
  const data = useWatch({ control, name: 'data' })
  const watchedSlug = watch('slug')

  const setSlug = useCallback(
    (value: string) => setValue('slug', value),
    [setValue],
  )
  useEntrySlugSeed({
    mode,
    control,
    fields: collectionFields,
    defaultLocale: collection.defaultLocale,
    setSlug,
  })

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
    formValues: watchedFormValues,
    getSlugValue,
    getPayload: getDraftPayload,
  })

  const missingLocales = useMemo(
    () =>
      computeMissingLocales({
        data,
        fields: collectionFields,
        supportedLocales: collection.supportedLocales,
        hasLocalizableFields,
      }),
    [data, collectionFields, collection.supportedLocales, hasLocalizableFields]
  )

  const {
    onSubmit,
    saveIfDirty,
    handleDiscardAndReload,
    handleForceOverwrite,
  } = useEntrySave({
    mode,
    collectionId: collection.id,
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
    isDirty,
    isSubmitting,
    hasConflict,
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
    saveIfDirty,
    publishMutation,
    unpublishMutation,
    schedulePublishMutation,
    scheduleUnpublishMutation,
    cancelScheduleMutation,
  })

  return (
    <form onSubmit={handleSubmit(onSubmit)} className='space-y-6' data-mode={mode}>
      <EntryFormToolbar
        editableEntry={editableEntry}
        slugLabel={resolveEntryLabel(watchedSlug, entry?.slug)}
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
        <div className='space-y-4'>
          <EntryVersionTabs
            editableEntry={editableEntry}
            content={
              <EntryContentCard
                collection={collection}
                fields={collectionFields}
                control={control}
                dataErrors={errors.data}
                isSubmitting={isSubmitting}
                entryId={entry?.id}
                hasLocalizableFields={hasLocalizableFields}
                activeLocale={activeLocale}
                onLocaleChange={setActiveLocale}
                missingLocales={missingLocales}
              />
            }
            onRollbackRequest={setRollbackVersion}
          />
        </div>

        <EntryPreviewPane
          open={preview.showLivePreview}
          panelProps={preview.panelProps}
          watchedSlug={watchedSlug}
          entry={entry}
          status={watch('status')}
          activeLocale={activeLocale}
          collection={collection}
          entryData={watch('data') as Record<string, unknown> | undefined}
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
