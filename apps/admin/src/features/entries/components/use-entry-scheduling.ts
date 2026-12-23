import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import type {
  Entry,
  useCancelSchedule,
  usePublishEntry,
  useSchedulePublish,
  useScheduleUnpublish,
  useUnpublishEntry,
} from '../api/entries-api'
import { formatToDatetimeLocal, validateScheduledDate } from './entry-form-utils'

type PublishMutation = ReturnType<typeof usePublishEntry>
type UnpublishMutation = ReturnType<typeof useUnpublishEntry>
type SchedulePublishMutation = ReturnType<typeof useSchedulePublish>
type ScheduleUnpublishMutation = ReturnType<typeof useScheduleUnpublish>
type CancelScheduleMutation = ReturnType<typeof useCancelSchedule>

export function useEntryScheduling(args: {
  entry?: Entry
  // R15 P1-4: version ref maintained by the save hook (ratchets on save);
  // lifecycle commands pin it AFTER saveIfDirty, never the stale prop.
  currentVersionRef: { current: number }
  saveIfDirty: () => Promise<boolean>
  publishMutation: PublishMutation
  unpublishMutation: UnpublishMutation
  schedulePublishMutation: SchedulePublishMutation
  scheduleUnpublishMutation: ScheduleUnpublishMutation
  cancelScheduleMutation: CancelScheduleMutation
}) {
  const { entry, saveIfDirty, currentVersionRef } = args
  const { publishMutation, unpublishMutation } = args
  const { schedulePublishMutation, scheduleUnpublishMutation, cancelScheduleMutation } = args

  const [scheduledPublishAt, setScheduledPublishAt] = useState(() =>
    formatToDatetimeLocal(entry?.publishAt),
  )
  const [scheduledUnpublishAt, setScheduledUnpublishAt] = useState(() =>
    formatToDatetimeLocal(entry?.unpublishAt),
  )
  const [showScheduleControls, setShowScheduleControls] = useState(false)

  useEffect(() => {
    if (entry?.publishAt) {
      setScheduledPublishAt(formatToDatetimeLocal(entry.publishAt))
    }
    if (entry?.unpublishAt) {
      setScheduledUnpublishAt(formatToDatetimeLocal(entry.unpublishAt))
    }
  }, [entry?.id, entry?.publishAt, entry?.unpublishAt])

  const toggleScheduleControls = useCallback(
    () => setShowScheduleControls((prev) => !prev),
    [],
  )

  const handlePublishNow = useCallback(async () => {
    if (!entry) return
    try {
      if (!(await saveIfDirty())) return
      const result = await publishMutation.mutateAsync({ id: entry.id, optimisticVersion: currentVersionRef.current })
      if (result?.schedulerSyncRequired) {
        toast.warning('Published, but schedule cancellation is unconfirmed — the entry may still publish on its old schedule.')
      } else {
        toast.success('Entry published successfully')
      }
    } catch {
      toast.error('Failed to publish entry')
    }
  }, [entry, saveIfDirty, currentVersionRef, publishMutation])

  const handleUnpublishNow = useCallback(async () => {
    if (!entry) return
    try {
      if (!(await saveIfDirty())) return
      const result = await unpublishMutation.mutateAsync({ id: entry.id, optimisticVersion: currentVersionRef.current })
      if (result?.schedulerSyncRequired) {
        toast.warning('Unpublished, but schedule cancellation is unconfirmed — the entry may still publish.')
      } else {
        toast.success('Entry unpublished (moved to draft)')
      }
    } catch {
      toast.error('Failed to unpublish entry')
    }
  }, [entry, saveIfDirty, currentVersionRef, unpublishMutation])

  const handleSchedulePublish = useCallback(async () => {
    if (!entry || !scheduledPublishAt) return

    const scheduled = validateScheduledDate(scheduledPublishAt, 'publish')
    if (!scheduled.ok) {
      toast.error(scheduled.message)
      return
    }

    try {
      if (!(await saveIfDirty())) return
      await schedulePublishMutation.mutateAsync({
        id: entry.id,
        publishAt: scheduled.isoDate,
        optimisticVersion: currentVersionRef.current,
      })
      toast.success('Publish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule publish')
    }
  }, [entry, scheduledPublishAt, saveIfDirty, currentVersionRef, schedulePublishMutation])

  const handleScheduleUnpublish = useCallback(async () => {
    if (!entry || !scheduledUnpublishAt) return

    const scheduled = validateScheduledDate(scheduledUnpublishAt, 'unpublish')
    if (!scheduled.ok) {
      toast.error(scheduled.message)
      return
    }

    try {
      if (!(await saveIfDirty())) return
      await scheduleUnpublishMutation.mutateAsync({
        id: entry.id,
        unpublishAt: scheduled.isoDate,
        optimisticVersion: currentVersionRef.current,
      })
      toast.success('Unpublish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule unpublish')
    }
  }, [entry, scheduledUnpublishAt, saveIfDirty, currentVersionRef, scheduleUnpublishMutation])

  const handleCancelSchedule = useCallback(async () => {
    if (!entry) return
    try {
      const result = await cancelScheduleMutation.mutateAsync({ id: entry.id, optimisticVersion: currentVersionRef.current })
      setScheduledPublishAt('')
      setScheduledUnpublishAt('')
      // R15 P1-5: never toast a clean cancel when the DO cancel was lost.
      if (result?.schedulerSyncRequired) {
        toast.warning('Schedule cancelled, but cancellation is unconfirmed — the armed transition may still fire.')
      } else {
        toast.success('Schedule cancelled')
      }
    } catch {
      toast.error('Failed to cancel schedule')
    }
  }, [entry, currentVersionRef, cancelScheduleMutation])

  return {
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
  }
}
