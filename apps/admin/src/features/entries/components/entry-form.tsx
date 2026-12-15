import { zodResolver } from '@hookform/resolvers/zod'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ComponentProps, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Controller, type Control, type FieldValues, useForm, useWatch } from 'react-hook-form'
import { toast } from 'sonner'
import type { z } from 'zod'
import { edenGet, edenPost } from '@/lib/eden-client'
import { ApiClientError } from '@/lib/api-error'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { useVersion, useVersionDiff } from '@/features/versioning/api'
import { RollbackDialog } from '@/features/versioning/components/rollback-dialog'
import { VersionDiff } from '@/features/versioning/components/version-diff'
import { VersionHistory } from '@/features/versioning/components/version-history'
import { slugify } from '@/lib/slugify'
import { useTenantStore } from '@/stores/tenant-store'
import {
  EDGECMS_PREVIEW_READY_TYPE,
  sendDraftPreviewUpdate,
} from '@edgecms/client'
import {
  Calendar,
  Eye,
} from 'lucide-react'
import { EntrySchedulingPanel } from './entry-scheduling-panel'
import { EntryPreviewPanel } from './entry-preview-panel'
import type { Entry, EntryStatus } from '../api/entries-api'
import {
  entriesKeys,
  useCancelSchedule,
  useCreateEntry,
  usePublishEntry,
  useSchedulePublish,
  useScheduleUnpublish,
  useUnpublishEntry,
  useUpdateEntry,
} from '../api/entries-api'
import { logger } from '@/lib/logger'
import {
  buildEntryFormSchema,
  buildInitialEntryData,
  getAutosaveConflictWarning,
  getFieldErrorMessage,
} from './entry-form-schema'
import { FieldRenderer } from './field-renderer'
import { LocaleSwitcher } from './locale-switcher'

type EntryFormProps = {
  collection: CollectionDefinition
  entry?: Entry
  mode: 'create' | 'edit'
  onSaved?: (slug: string) => void
}

/**
 * Validates the free-text preview target URL and returns its origin, or null
 * when the URL is missing, malformed, or not http(s). Draft content and preview
 * tokens must never be sent to (or accepted from) arbitrary origins/schemes.
 *
 * `allowedOrigins` is the active tenant's declared front-end origin set. When the
 * tenant declares at least one usable origin, a target outside it is rejected:
 * the minted token is bound to a specific front-end and must not be delivered to
 * an origin the operator never configured.
 */
export function getPreviewTargetOrigin(rawUrl: string, allowedOrigins?: string[]): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  try {
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'
    const url = new URL(rawUrl, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (allowedOrigins && allowedOrigins.length > 0 && !allowedOrigins.includes(url.origin)) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

type TenantPreviewConfig = {
  targetUrl?: string | null
  corsOrigin?: string | null
}

/**
 * Origins the active tenant declares as its own front-end. Wildcard or malformed
 * values are ignored rather than treated as "anything goes".
 */
export function collectTenantPreviewOrigins(tenant: TenantPreviewConfig | undefined): string[] {
  if (!tenant) return []
  const origins: string[] = []
  for (const candidate of [tenant.targetUrl, tenant.corsOrigin]) {
    if (typeof candidate !== 'string' || !candidate) continue
    try {
      const parsed = new URL(candidate)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
        if (!origins.includes(parsed.origin)) origins.push(parsed.origin)
      }
    } catch {
      // Not a URL (for example "*"): contributes no allowed origin.
    }
  }
  return origins
}

const ENTRY_STATUSES = ['draft', 'published', 'scheduled', 'archived'] as const satisfies EntryStatus[]
const ENTRY_STATUS_LABELS = {
  draft: 'Draft',
  published: 'Published',
  scheduled: 'Scheduled',
  archived: 'Archived',
} satisfies Record<EntryStatus, string>

/**
 * Owns the whole-form subscription for live-preview streaming so the
 * EntryForm root does not re-render on every keystroke. Mounted only
 * while the preview pane is open; streams are debounced (150ms) so a
 * burst of keystrokes collapses into one postMessage with the latest
 * values (streamDraftUpdate reads via getValues() at fire time).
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

// Same inferred shape the component-local schema produced (built from the
// collection fields); hoisted so extracted watch components can share it.
type EntryFormValues = z.infer<ReturnType<typeof buildEntryFormSchema>>

/** Create-mode slug autogen: owns the title/name/first-text watches so the
 *  form root does not subscribe to them in edit mode (where the effect no-ops). */
function SlugAutogenEffect({
  control,
  currentSlug,
  defaultLocale,
  firstTextFieldName,
  setValue,
}: {
  control: Control<EntryFormValues>
  currentSlug?: string
  defaultLocale: string
  firstTextFieldName?: string
  setValue: ReturnType<typeof useForm<EntryFormValues>>['setValue']
}) {
  const titleCandidate = useWatch({ control, name: 'data.title' })
  const nameCandidate = useWatch({ control, name: 'data.name' })
  const firstTextFieldValue = useWatch({
    control,
    name: firstTextFieldName ? (`data.${firstTextFieldName}` as const) : ('data' as const),
  })

  useEffect(() => {
    if (!currentSlug?.trim()) {
      const titleField = titleCandidate ?? nameCandidate
      if (titleField && typeof titleField === 'string') {
        setValue('slug', slugify(titleField))
      } else if (titleField && typeof titleField === 'object') {
        const titleValue = (titleField as Record<string, unknown>)[defaultLocale]
        if (titleValue && typeof titleValue === 'string') {
          setValue('slug', slugify(titleValue))
        }
      } else {
        const fieldValue = firstTextFieldValue
        if (typeof fieldValue === 'string') {
          setValue('slug', slugify(fieldValue))
        } else if (typeof fieldValue === 'object' && fieldValue !== null) {
          const localizedValue = (fieldValue as Record<string, unknown>)[defaultLocale]
          if (localizedValue && typeof localizedValue === 'string') {
            setValue('slug', slugify(localizedValue))
          }
        }
      }
    }
  }, [currentSlug, titleCandidate, nameCandidate, firstTextFieldValue, setValue, defaultLocale])

  return null
}

/** Locale switcher owning the missing-translation scan: subscribes to `data`
 *  here so keystrokes re-render only this subtree, not the whole form. */
function LocaleSwitcherWithMissing({
  control,
  fields,
  locales,
  defaultLocale,
  activeLocale,
  onLocaleChange,
}: {
  control: Control<EntryFormValues>
  fields: EntryFormProps['collection']['fields']
  locales: string[]
  defaultLocale: string
  activeLocale: string
  onLocaleChange: (locale: string) => void
}) {
  const data = useWatch({ control, name: 'data' })
  const missingLocales = useMemo(() => {
    if (!data) return {}
    const missing: Record<string, string[]> = {}
    for (const locale of locales) {
      const missingFields: string[] = []
      for (const field of fields) {
        if (field.localizable && field.required) {
          const fieldValue = data[field.name]
          if (
            !fieldValue ||
            typeof fieldValue !== 'object' ||
            !(fieldValue as Record<string, unknown>)[locale]
          ) {
            missingFields.push(field.name)
          }
        }
      }
      if (missingFields.length > 0) {
        missing[locale] = missingFields
      }
    }
    return missing
  }, [data, fields, locales])

  return (
    <LocaleSwitcher
      locales={locales}
      defaultLocale={defaultLocale}
      activeLocale={activeLocale}
      onLocaleChange={onLocaleChange}
      missingLocales={missingLocales}
    />
  )
}

type LivePreviewPaneProps = Omit<
  ComponentProps<typeof EntryPreviewPanel>,
  'entryData' | 'status'
> & {
  control: Control<EntryFormValues>
  onStream: () => void
}

/** Preview pane owning the `data`/`status` watches: mounted only while the
 *  preview is open, so closed-preview typing never reaches these subscriptions. */
function LivePreviewPane({ control, onStream, ...panelProps }: LivePreviewPaneProps) {
  const data = useWatch({ control, name: 'data' })
  const currentStatus = useWatch({ control, name: 'status' })
  return (
    <div data-testid='live-preview-pane' className='sticky top-4 space-y-3'>
      <PreviewStreamEffect control={control} onStream={onStream} />
      <EntryPreviewPanel
        {...panelProps}
        status={currentStatus || 'draft'}
        entryData={data as Record<string, unknown> | undefined}
      />
    </div>
  )
}

export function EntryForm({ collection, entry, mode, onSaved }: EntryFormProps) {
  const createMutation = useCreateEntry()
  const updateMutation = useUpdateEntry()
  const publishMutation = usePublishEntry()
  const unpublishMutation = useUnpublishEntry()
  const schedulePublishMutation = useSchedulePublish()
  const scheduleUnpublishMutation = useScheduleUnpublish()
  const cancelScheduleMutation = useCancelSchedule()

  const [lastAutosavedAt, setLastAutosavedAt] = useState<Date | null>(null)
  const [isAutosaving, setIsAutosaving] = useState(false)
  const [scheduledPublishAt, setScheduledPublishAt] = useState('')
  const [scheduledUnpublishAt, setScheduledUnpublishAt] = useState('')
  const [showScheduleControls, setShowScheduleControls] = useState(false)

  // L10b-M4: after a 409 version conflict the autosave loop must stop hammering
  // with a stale optimisticVersion. Pause it and reconcile against the server
  // (invalidate the entry queries) until the user resolves the conflict.
  const queryClient = useQueryClient()
  const [versionConflict, setVersionConflict] = useState(false)

  const pauseAutosaveOnConflict = useCallback(
    (entryId: string) => {
      setVersionConflict(true)
      void queryClient.invalidateQueries({ queryKey: entriesKeys.detail(entryId) })
      void queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
    },
    [queryClient]
  )

  // Track latest known version to avoid 409 conflicts between background autosave and manual save
  const currentVersionRef = useRef(entry?.version ?? 1)
  useEffect(() => {
    if (entry?.version != null) {
      currentVersionRef.current = Math.max(currentVersionRef.current, entry.version)
    }
  }, [entry?.version])

  // Track active locale for editing
  const [activeLocale, setActiveLocale] = useState(collection.defaultLocale)

  const [activeTab, setActiveTab] = useState<'content' | 'history' | 'diff'>('content')
  const [selectedDiffPair, setSelectedDiffPair] = useState<{ v1: string; v2: string } | null>(null)
  const [rollbackVersion, setRollbackVersion] = useState<{
    id: string
    version: number
    timestamp: string
  } | null>(null)

  const { data: selectedVersionOne } = useVersion(entry?.id ?? '', selectedDiffPair?.v1 ?? '')
  const { data: selectedVersionTwo } = useVersion(entry?.id ?? '', selectedDiffPair?.v2 ?? '')
  const { data: versionDiffs, isLoading: isLoadingVersionDiff } = useVersionDiff(
    entry?.id ?? '',
    selectedDiffPair?.v1 ?? '',
    selectedDiffPair?.v2 ?? ''
  )
  const autosaveConflictWarning =
    mode === 'edit' && entry?.serverDraftVersion
      ? getAutosaveConflictWarning({
          localVersion: entry.version,
          remoteVersion: entry.serverDraftVersion,
        })
      : undefined

  // Check if collection has any localizable fields
  const hasLocalizableFields = useMemo(
    () => collection.fields.some((field) => field.localizable),
    [collection.fields]
  )
  // Build dynamic schema based on collection fields
  const entryFormSchema = useMemo(
    () => buildEntryFormSchema(collection.fields),
    [collection.fields]
  )


  const form = useForm<EntryFormValues>({
    resolver: zodResolver(entryFormSchema),
    defaultValues: entry
      ? {
          slug: entry.slug,
          status: entry.status,
          data: entry.data as Record<string, unknown>,
        }
      : {
          slug: '',
          status: 'draft',
          data: buildInitialEntryData(collection),
        },
  })

  const { control, handleSubmit, setValue, getValues, formState } = form
  const { errors, isSubmitting } = formState

  // Live Draft Preview & Real-Time PostMessage Streaming State
  const tenantSlug = useTenantStore((s) => s.tenantSlug) ?? ''
  const [showLivePreview, setShowLivePreview] = useState(false)
  const [previewTargetUrl, setPreviewTargetUrl] = useState('http://localhost:3000/preview')
  const [previewToken, setPreviewToken] = useState<string | null>(null)
  const [previewMintedOrigin, setPreviewMintedOrigin] = useState<string | null>(null)
  const [previewDevice, setPreviewDevice] = useState<'desktop' | 'tablet' | 'mobile'>('desktop')
  const [previewView, setPreviewView] = useState<'iframe' | 'inspector'>('iframe')
  const [iframeReady, setIframeReady] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const currentSlug = useWatch({ control, name: 'slug' })

  // The preview target must be the tenant's own front-end, not whatever is typed
  // into the target box. Loaded only while the preview pane is open.
  const tenantPreviewConfig = useQuery({
    queryKey: ['tenant-preview-config', tenantSlug],
    queryFn: ({ signal }) =>
      edenGet<TenantPreviewConfig>(`/admin/tenants/${encodeURIComponent(tenantSlug)}`, { signal }),
    enabled: showLivePreview && !!tenantSlug && tenantSlug !== 'default',
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const tenantPreviewOrigins = useMemo(
    () => collectTenantPreviewOrigins(tenantPreviewConfig.data),
    [tenantPreviewConfig.data]
  )

  const fetchPreviewToken = useCallback(async () => {
    if (!tenantSlug) {
      toast.error('Select a tenant before previewing')
      return
    }
    const mintedOrigin = getPreviewTargetOrigin(previewTargetUrl, tenantPreviewOrigins)
    if (!mintedOrigin) {
      toast.error('Preview target URL must be a valid http(s) URL on the tenant front-end')
      return
    }
    try {
      // Shared client supplies the CSRF header, bearer token, and cookies
      // the mint route requires; a raw fetch fails the CSRF gate silently.
      const data = await edenPost<{ token: string }>(
        `/tenants/${encodeURIComponent(tenantSlug)}/public/preview-token`,
        {
          tenantSlug,
          entrySlug: getValues('slug') || entry?.slug || 'draft-entry',
          entryId: entry?.id,
          collectionSlug: collection.slug,
          previewUrl: previewTargetUrl,
          ttlSeconds: 3600,
        }
      )
      setPreviewToken(data.token)
      setPreviewMintedOrigin(mintedOrigin)
    } catch (err) {
      logger.warn('Failed to fetch preview token', err)
      toast.error(
        'Failed to sign preview token. Your session may have expired; sign in again and retry.'
      )
    }
  }, [tenantSlug, getValues, entry?.slug, entry?.id, collection.slug, previewTargetUrl, tenantPreviewOrigins])

  const toggleLivePreview = () => {
    setShowLivePreview((prev) => {
      const next = !prev
      if (next && !previewToken) {
        void fetchPreviewToken()
      }
      return next
    })
  }

  // Delivery is pinned twice over: the target must be an origin the tenant owns,
  // and it must still be the origin the token was minted for. Editing the target
  // after a mint drops the stale binding instead of reusing it elsewhere.
  const previewOrigin = useMemo(() => {
    const current = getPreviewTargetOrigin(previewTargetUrl, tenantPreviewOrigins)
    if (!current) return null
    if (previewToken && previewMintedOrigin !== current) return null
    return current
  }, [previewTargetUrl, tenantPreviewOrigins, previewToken, previewMintedOrigin])

  const handlePreviewTargetUrlChange = useCallback(
    (url: string) => {
      if (url !== previewTargetUrl) {
        setPreviewToken(null)
        setPreviewMintedOrigin(null)
        setIframeReady(false)
      }
      setPreviewTargetUrl(url)
    },
    [previewTargetUrl]
  )

  const computedPreviewUrl = useMemo(() => {
    if (!previewOrigin) return ''
    try {
      const url = new URL(
        previewTargetUrl,
        typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000'
      )
      if (previewToken) url.searchParams.set('previewToken', previewToken)
      if (tenantSlug) url.searchParams.set('tenant', tenantSlug)
      const currentSlugVal = currentSlug || entry?.slug
      if (currentSlugVal) url.searchParams.set('slug', currentSlugVal)
      return url.toString()
    } catch {
      return ''
    }
  }, [previewTargetUrl, previewOrigin, previewToken, tenantSlug, currentSlug, entry?.slug])

  const streamDraftUpdate = useCallback(() => {
    if (!previewOrigin || !iframeRef.current?.contentWindow) return

    const currentValues = getValues()
    const payload = {
      slug: currentValues.slug,
      status: currentValues.status,
      data: currentValues.data,
      locale: activeLocale,
      collectionSlug: collection.slug,
      updatedAt: new Date().toISOString(),
    }

    sendDraftPreviewUpdate(iframeRef.current.contentWindow, payload, {
      token: previewToken ?? undefined,
      targetOrigin: previewOrigin,
    })
  }, [getValues, activeLocale, collection.slug, previewToken, previewOrigin])

  // Bi-directional postMessage listener for iframe handshake.
  // Only accept the ready signal from the pinned preview origin AND the exact
  // iframe window we embedded; otherwise any frame could trigger draft streams.
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        event.data?.type === EDGECMS_PREVIEW_READY_TYPE &&
        previewOrigin !== null &&
        event.origin === previewOrigin &&
        event.source === iframeRef.current?.contentWindow
      ) {
        setIframeReady(true)
        streamDraftUpdate()
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [streamDraftUpdate, previewOrigin])

  const collectionFields = useMemo(() => collection.fields, [collection.fields])
  const firstTextFieldName = useMemo(
    () => collectionFields.find((field) => field.type === 'text')?.name,
    [collectionFields]
  )

  const onSubmit = async (formData: EntryFormValues) => {
    try {
      if (mode === 'create') {
        const created = await createMutation.mutateAsync({
          collectionId: collection.id,
          slug: formData.slug,
          data: formData.data,
        })
        if (!created) return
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
        if (!updated) return
        if (updated.version) {
          currentVersionRef.current = updated.version
        }
        toast.success('Entry updated successfully')
      }
      if (onSaved) {
        onSaved(formData.slug)
      }
    } catch (error) {
      logger.error('Form submission error:', error)
      if (error instanceof ApiClientError && error.status === 409) {
        // use-execute-command already toasted the conflict; the missing piece
        // is reconciliation: stop the stale-version loop and refetch the entry.
        if (entry) pauseAutosaveOnConflict(entry.id)
        else setVersionConflict(true)
      } else {
        toast.error(`Failed to ${mode === 'create' ? 'create' : 'update'} entry`)
      }
    }
  }

  const autosaveStateRef = useRef({
    isDirty: formState.isDirty,
    isSubmitting,
    isAutosaving,
    versionConflict,
    entry,
    form,
  })
  useEffect(() => {
    autosaveStateRef.current = {
      isDirty: formState.isDirty,
      isSubmitting,
      isAutosaving,
      versionConflict,
      entry,
      form,
    }
  })

  // 30-second periodic background draft auto-save loop (C-06)
  useEffect(() => {
    if (mode !== 'edit' || !entry) return
    const interval = setInterval(async () => {
      const {
        isDirty,
        isSubmitting: submitting,
        isAutosaving: saving,
        versionConflict: conflictPaused,
        entry: curEntry,
        form: curForm,
      } = autosaveStateRef.current
      if (isDirty && !submitting && !saving && !conflictPaused && curEntry) {
        const values = curForm.getValues()
        try {
          setIsAutosaving(true)
          const updated = await updateMutation.mutateAsync({
            id: curEntry.id,
            input: {
              slug: values.slug,
              data: values.data,
            },
            optimisticVersion: currentVersionRef.current,
          })
          if (updated?.version) {
            currentVersionRef.current = updated.version
          }
          if (updated) setLastAutosavedAt(new Date())
          curForm.reset(values)
        } catch (err) {
          logger.warn('Draft background autosave failed:', err)
          if (err instanceof ApiClientError && err.status === 409) {
            // Stop the loop and reconcile instead of re-firing the same stale
            // version every 30 seconds.
            pauseAutosaveOnConflict(curEntry.id)
          }
        } finally {
          setIsAutosaving(false)
        }
      }
    }, 30_000)

    return () => clearInterval(interval)
  }, [mode, entry?.id, updateMutation, pauseAutosaveOnConflict])

  const handlePublishNow = async () => {
    if (!entry) return
    try {
      const result = await publishMutation.mutateAsync(entry.id)
      if (!result?.entry) return
      // `schedulerSyncRequired` is "could not confirm the DO cancel", never
      // "nothing was armed": the transition the entry was already scheduled for
      // may still fire. Saying "published successfully" there hides an unwanted
      // publish behind a green toast.
      if (result.schedulerSyncRequired) {
        toast.warning(
          'Published, but schedule cancellation is unconfirmed — the entry may still publish on its old schedule.'
        )
      } else {
        toast.success('Entry published successfully')
      }
    } catch {
      toast.error('Failed to publish entry')
    }
  }

  const handleUnpublishNow = async () => {
    if (!entry) return
    try {
      const result = await unpublishMutation.mutateAsync(entry.id)
      if (!result?.entry) return
      if (result.schedulerSyncRequired) {
        toast.warning(
          'Unpublished, but schedule cancellation is unconfirmed — the entry may still publish.'
        )
      } else {
        toast.success('Entry unpublished (moved to draft)')
      }
    } catch {
      toast.error('Failed to unpublish entry')
    }
  }

  const handleSchedulePublish = async () => {
    if (!entry || !scheduledPublishAt) return
    const date = new Date(scheduledPublishAt)
    if (isNaN(date.getTime())) {
      toast.error('Please select a valid publish date and time')
      return
    }
    if (date.getTime() <= Date.now()) {
      toast.error('Scheduled publish date must be in the future')
      return
    }
    try {
      const scheduled = await schedulePublishMutation.mutateAsync({
        id: entry.id,
        publishAt: date.toISOString(),
      })
      if (!scheduled) return
      toast.success('Publish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule publish')
    }
  }

  const handleScheduleUnpublish = async () => {
    if (!entry || !scheduledUnpublishAt) return
    const date = new Date(scheduledUnpublishAt)
    if (isNaN(date.getTime())) {
      toast.error('Please select a valid unpublish date and time')
      return
    }
    if (date.getTime() <= Date.now()) {
      toast.error('Scheduled unpublish date must be in the future')
      return
    }
    try {
      const scheduled = await scheduleUnpublishMutation.mutateAsync({
        id: entry.id,
        unpublishAt: date.toISOString(),
      })
      if (!scheduled) return
      toast.success('Unpublish scheduled successfully')
      setShowScheduleControls(false)
    } catch {
      toast.error('Failed to schedule unpublish')
    }
  }

  const handleCancelSchedule = async () => {
    if (!entry) return
    try {
      const cancelled = await cancelScheduleMutation.mutateAsync(entry.id)
      if (!cancelled) return
      toast.success('Schedule cancelled')
    } catch {
      toast.error('Failed to cancel schedule')
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className='space-y-6' data-mode={mode}>
      {mode === 'create' && (
        <SlugAutogenEffect
          control={control}
          currentSlug={currentSlug}
          defaultLocale={collection.defaultLocale}
          firstTextFieldName={firstTextFieldName}
          setValue={setValue}
        />
      )}
      <div className='flex items-center gap-3'>
        <p className='text-sm font-medium'>{currentSlug || entry?.slug || 'New entry'}</p>
        {mode === 'edit' && entry && <p className='text-xs text-muted-foreground'>v{entry.version}</p>}

        {/* Auto-save indicator (C-06) */}
        {isAutosaving && (
          <span data-testid='autosave-status' className='text-xs text-muted-foreground animate-pulse'>
            Autosaving draft...
          </span>
        )}
        {!isAutosaving && lastAutosavedAt && (
          <span data-testid='autosave-status' className='text-xs text-muted-foreground'>
            Draft autosaved {lastAutosavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}

        {/* Publishing & Scheduling controls for edit mode (C-07) */}
        {mode === 'edit' && entry ? (
          <div className='ml-auto flex items-center gap-2'>
            <Button
              type='button'
              variant={showLivePreview ? 'secondary' : 'outline'}
              size='sm'
              className='h-8 px-2.5 text-xs'
              onClick={toggleLivePreview}
              data-testid='live-preview-toggle'
            >
              <Eye className='mr-1.5 size-3.5' />
              {showLivePreview ? 'Hide Preview' : 'Live Preview'}
            </Button>
            <Button
              type='button'
              variant='outline'
              size='sm'
              className='h-8 px-2.5 text-xs'
              onClick={() => setShowScheduleControls((prev) => !prev)}
            >
              <Calendar className='mr-1.5 size-3.5' />
              Schedule
            </Button>
            {entry.status === 'published' ? (
              <Button
                type='button'
                variant='outline'
                size='sm'
                className='h-8 px-3'
                disabled={unpublishMutation.isPending}
                onClick={handleUnpublishNow}
              >
                {unpublishMutation.isPending ? 'Unpublishing...' : 'Unpublish'}
              </Button>
            ) : (
              <Button
                type='button'
                variant='secondary'
                size='sm'
                className='h-8 px-3'
                disabled={publishMutation.isPending}
                onClick={handlePublishNow}
              >
                {publishMutation.isPending ? 'Publishing...' : 'Publish'}
              </Button>
            )}
            <Button type='submit' disabled={isSubmitting} size='sm' className='h-8 px-3'>
              {isSubmitting ? 'Saving...' : 'Save'}
            </Button>
          </div>
        ) : (
          <div className='ml-auto flex items-center gap-2'>
            <Button
              type='button'
              variant={showLivePreview ? 'secondary' : 'outline'}
              size='sm'
              className='h-8 px-2.5 text-xs'
              onClick={toggleLivePreview}
              data-testid='live-preview-toggle'
            >
              <Eye className='mr-1.5 size-3.5' />
              {showLivePreview ? 'Hide Preview' : 'Live Preview'}
            </Button>
            <Button type='submit' disabled={isSubmitting} size='sm' className='h-8 px-3'>
              {isSubmitting ? 'Saving...' : 'Save'}
            </Button>
          </div>
        )}
      </div>

      {/* Scheduled Publishing Panel (C-07) */}
      {showScheduleControls && mode === 'edit' && entry && (
        <EntrySchedulingPanel
          entry={entry}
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
      {autosaveConflictWarning && (
        <p className='rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900'>
          {autosaveConflictWarning}
        </p>
      )}
      {versionConflict && (
        <div
          role='alert'
          className='rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm'
        >
          <p>
            Autosave paused because the server has a newer version of this entry. Your unsaved
            edits are kept.
          </p>
          <div className='mt-2 flex flex-wrap gap-2'>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => {
                if (entry) {
                  // Reload the (refetched) server draft; local edits are dropped
                  // deliberately as the user's explicit choice.
                  form.reset({
                    slug: entry.slug,
                    status: entry.status,
                    data: entry.data as Record<string, unknown>,
                  })
                }
                setVersionConflict(false)
              }}
            >
              Reload server version
            </Button>
            <Button
              type='button'
              size='sm'
              onClick={() => {
                // Explicit overwrite decision: resume with the version ratcheted
                // from the refetched server entry.
                setVersionConflict(false)
                void handleSubmit(onSubmit)()
              }}
            >
              Save my changes over it
            </Button>
          </div>
        </div>
      )}

      <div className={showLivePreview ? 'grid grid-cols-1 xl:grid-cols-2 gap-6 items-start' : 'space-y-4'}>
        <div className='space-y-4'>
          <Tabs
            value={activeTab}
            onValueChange={(value) => setActiveTab(value as typeof activeTab)}
            className='gap-3'
          >
            <TabsList className='w-fit'>
              <TabsTrigger value='content'>Content</TabsTrigger>
              {mode === 'edit' && entry && <TabsTrigger value='history'>History</TabsTrigger>}
              {mode === 'edit' && entry && selectedDiffPair && <TabsTrigger value='diff'>Diff</TabsTrigger>}
            </TabsList>

            <TabsContent value='content' className='space-y-4'>
              <Card>
                <CardContent className='space-y-6 p-5 sm:p-6'>
                  {hasLocalizableFields && (
                    <LocaleSwitcherWithMissing
                      control={control}
                      fields={collectionFields}
                      locales={collection.supportedLocales}
                      defaultLocale={collection.defaultLocale}
                      activeLocale={activeLocale}
                      onLocaleChange={setActiveLocale}
                    />
                  )}

                  <div className='grid grid-cols-1 gap-4 md:grid-cols-2'>
                    <div className='space-y-2'>
                      <Label htmlFor='entry-slug'>Slug</Label>
                      <Controller
                        name='slug'
                        control={control}
                        render={({ field: controllerField }) => (
                          <Input
                            id='entry-slug'
                            value={controllerField.value}
                            onChange={controllerField.onChange}
                            placeholder='entry-slug'
                            disabled={isSubmitting}
                          />
                        )}
                      />
                    </div>
                    <div className='space-y-2'>
                      <Label htmlFor='entry-status'>Status</Label>
                      <Controller
                        name='status'
                        control={control}
                        render={({ field: controllerField }) => (
                          <Select
                            value={controllerField.value}
                            onValueChange={controllerField.onChange}
                            disabled
                          >
                            <SelectTrigger id='entry-status' data-testid='entry-status-trigger'>
                              <SelectValue placeholder='Select status' />
                            </SelectTrigger>
                            <SelectContent>
                              {ENTRY_STATUSES.map((status) => (
                                <SelectItem key={status} value={status}>
                                  {ENTRY_STATUS_LABELS[status]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      />
                      <p className='text-xs text-muted-foreground'>
                        Use publishing actions to change lifecycle status.
                      </p>
                    </div>
                  </div>

                  <div data-testid='entry-content-layout' className='grid grid-cols-1 gap-6 lg:grid-cols-2'>
                    {collectionFields.map((field) => {
                      const width = (field.options?.width as string | undefined) ?? 'half'
                      const widthClass = width === 'full' ? 'md:col-span-2' : 'md:col-span-1'

                      return (
                        <div key={field.name} className={widthClass}>
                          <Controller
                            name={`data.${field.name}` as const}
                            control={control}
                            render={({ field: controllerField }) => (
                              <FieldRenderer
                                field={field}
                                value={controllerField.value}
                                onChange={controllerField.onChange}
                                error={getFieldErrorMessage(errors.data, field.name, activeLocale)}
                                disabled={isSubmitting}
                                entryId={entry?.id}
                                collectionId={collection.id}
                                activeLocale={activeLocale}
                              />
                            )}
                          />
                        </div>
                      )
                    })}
                  </div>

                  {collection.fields.length === 0 && (
                    <p className='text-muted-foreground text-center py-8'>
                      No fields defined for this collection.
                    </p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            {mode === 'edit' && entry && (
              <TabsContent value='history'>
                <Card>
                  <CardContent className='p-0'>
                    <VersionHistory
                      entryId={entry.id}
                      currentVersion={entry.version}
                      isOpen={true}
                      onToggle={() => {}}
                      onDiffRequest={(v1, v2) => {
                        setSelectedDiffPair({ v1, v2 })
                        setActiveTab('diff')
                      }}
                    />
                  </CardContent>
                </Card>
              </TabsContent>
            )}

            {mode === 'edit' && entry && selectedDiffPair && (
              <TabsContent value='diff'>
                <Card>
                  <CardContent className='space-y-4 p-5 sm:p-6'>
                    <h3 className='text-sm font-medium text-muted-foreground'>Version Diff</h3>
                    {isLoadingVersionDiff ? (
                      <p className='text-sm text-muted-foreground'>Loading diff...</p>
                    ) : (
                      <VersionDiff
                        diffs={versionDiffs ?? []}
                        olderVersion={selectedVersionOne?.version ?? 0}
                        newerVersion={selectedVersionTwo?.version ?? 0}
                        onRollback={() => {
                          if (!selectedVersionOne) return
                          setRollbackVersion({
                            id: selectedVersionOne.id,
                            version: selectedVersionOne.version,
                            timestamp: selectedVersionOne.createdAt,
                          })
                        }}
                        rollbackDisabled={!selectedVersionOne}
                      />
                    )}
                  </CardContent>
                </Card>
              </TabsContent>
            )}
          </Tabs>
        </div>

        {showLivePreview && (
          <LivePreviewPane
            control={control}
            onStream={streamDraftUpdate}
            iframeReady={iframeReady}
            previewView={previewView}
            setPreviewView={setPreviewView}
            previewDevice={previewDevice}
            setPreviewDevice={setPreviewDevice}
            computedPreviewUrl={computedPreviewUrl}
            iframeRef={iframeRef}
            onClosePreview={() => setShowLivePreview(false)}
            previewTargetUrl={previewTargetUrl}
            setPreviewTargetUrl={handlePreviewTargetUrlChange}
            previewToken={previewToken}
            onFetchPreviewToken={fetchPreviewToken}
            onIframeLoad={() => {
              setIframeReady(true)
              streamDraftUpdate()
            }}
            slug={currentSlug || entry?.slug || ''}
            activeLocale={activeLocale}
            collection={collection}
          />
        )}
      </div>

      {mode === 'edit' && entry && (
        <RollbackDialog
          entryId={entry.id}
          version={rollbackVersion}
          onClose={() => setRollbackVersion(null)}
        />
      )}
    </form>
  )
}
