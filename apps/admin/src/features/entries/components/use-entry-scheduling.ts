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
  saveIfDirty: () => Promise<boolean>
  publishMutation: PublishMutation
  unpublishMutation: UnpublishMutation
  schedulePublishMutation: SchedulePublishMutation
  scheduleUnpublishMutation: ScheduleUnpublishMutation
  cancelScheduleMutation: CancelScheduleMutation
}) {
  const { entry, saveIfDirty } = args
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
      await publishMutation.mutateAsync(entry.id)
      toast.success('Entry published successfully')
    } catch {
      toast.error('Failed to publish entry')
    }
  }, [entry, saveIfDirty, publishMutation])

  const handleUnpublishNow = useCallback(async () => {
    if (!entry) return
    try {
      await unpublishMutation.mutateAsync(entry.id)
      toast.success('Entry unpublished (moved to draft)')
    } catch {
      toast.error('Failed to unpublish entry')
    }
  }, [entry, unpublishMutation])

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
      })
      toast.success('Publish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule publish')
    }
  }, [entry, scheduledPublishAt, saveIfDirty, schedulePublishMutation])

  const handleScheduleUnpublish = useCallback(async () => {
    if (!entry || !scheduledUnpublishAt) return

    const scheduled = validateScheduledDate(scheduledUnpublishAt, 'unpublish')
    if (!scheduled.ok) {
      toast.error(scheduled.message)
      return
    }

    try {
      await scheduleUnpublishMutation.mutateAsync({
        id: entry.id,
        unpublishAt: scheduled.isoDate,
      })
      toast.success('Unpublish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule unpublish')
    }
  }, [entry, scheduledUnpublishAt, scheduleUnpublishMutation])

  const handleCancelSchedule = useCallback(async () => {
    if (!entry) return
    try {
      await cancelScheduleMutation.mutateAsync(entry.id)
      setScheduledPublishAt('')
      setScheduledUnpublishAt('')
      toast.success('Schedule cancelled')
    } catch {
      toast.error('Failed to cancel schedule')
    }
  }, [entry, cancelScheduleMutation])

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
