import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { logger } from '@/lib/logger'
import { useTenantStore } from '@/stores/tenant-store'
import { EDGECMS_PREVIEW_READY_TYPE, sendDraftPreviewUpdate } from '@edgecms/client'
import type { Entry } from '../api/entries-api'

const FALLBACK_PREVIEW_ORIGIN = 'http://localhost:3000'
const DEFAULT_PREVIEW_TARGET_URL = 'http://localhost:3000/preview'
const PREVIEW_TOKEN_TTL_SECONDS = 3600

export type DraftPreviewPayload = {
  slug?: string
  status?: string
  data?: unknown
  locale: string
  collectionSlug: string
  updatedAt: string
}

type PreviewDevice = 'desktop' | 'tablet' | 'mobile'
type PreviewView = 'iframe' | 'inspector'

function getWindowOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : FALLBACK_PREVIEW_ORIGIN
}

function buildPreviewUrl(args: {
  previewTargetUrl: string
  previewToken: string | null
  tenantSlug: string
  slug: string | undefined
}): string {
  if (!args.previewTargetUrl) return ''

  try {
    const url = new URL(args.previewTargetUrl, getWindowOrigin())
    if (args.previewToken) url.searchParams.set('previewToken', args.previewToken)
    if (args.tenantSlug) url.searchParams.set('tenant', args.tenantSlug)
    if (args.slug) url.searchParams.set('slug', args.slug)
    return url.toString()
  } catch {
    return args.previewTargetUrl
  }
}

export function useEntryDraftPreview(args: {
  collectionSlug: string
  entry?: Entry
  formValues: { slug?: string } | undefined
  getSlugValue: () => string
  getPayload: () => DraftPreviewPayload
}) {
  const { collectionSlug, entry, formValues } = args
  const { getSlugValue, getPayload } = args

  const tenantSlug = useTenantStore((s) => s.tenantSlug) || 'default'

  const [showLivePreview, setShowLivePreview] = useState(false)
  const [previewTargetUrl, setPreviewTargetUrl] = useState(DEFAULT_PREVIEW_TARGET_URL)
  const [previewToken, setPreviewToken] = useState<string | null>(null)
  const [previewDevice, setPreviewDevice] = useState<PreviewDevice>('desktop')
  const [previewView, setPreviewView] = useState<PreviewView>('iframe')
  const [iframeReady, setIframeReady] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  const fetchPreviewToken = useCallback(async () => {
    if (!tenantSlug) return
    try {
      const res = await fetch(`/api/tenants/${encodeURIComponent(tenantSlug)}/public/preview-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantSlug,
          entrySlug: getSlugValue() || entry?.slug || 'draft-entry',
          entryId: entry?.id,
          collectionSlug,
          previewUrl: previewTargetUrl,
          ttlSeconds: PREVIEW_TOKEN_TTL_SECONDS,
        }),
      })
      if (res.ok) {
        const data = (await res.json()) as { token: string }
        setPreviewToken(data.token)
      }
    } catch (err) {
      logger.warn('Failed to fetch preview token', err)
    }
  }, [tenantSlug, getSlugValue, entry?.slug, entry?.id, collectionSlug, previewTargetUrl])

  const toggleLivePreview = () => {
    setShowLivePreview((prev) => {
      const next = !prev
      if (next && !previewToken) {
        void fetchPreviewToken()
      }
      return next
    })
  }

  const computedPreviewUrl = useMemo(() => {
    return buildPreviewUrl({
      previewTargetUrl,
      previewToken,
      tenantSlug,
      slug: formValues?.slug || entry?.slug,
    })
  }, [previewTargetUrl, previewToken, tenantSlug, formValues, entry?.slug])

  const streamDraftUpdate = useCallback(() => {
    if (!iframeRef.current?.contentWindow) return

    sendDraftPreviewUpdate(iframeRef.current.contentWindow, getPayload(), {
      token: previewToken ?? undefined,
      targetOrigin: '*',
    })
  }, [getPayload, previewToken])

  useEffect(() => {
    if (showLivePreview) {
      streamDraftUpdate()
    }
  }, [formValues, showLivePreview, streamDraftUpdate])

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === EDGECMS_PREVIEW_READY_TYPE) {
        setIframeReady(true)
        streamDraftUpdate()
      }
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [streamDraftUpdate])

  const closePreview = useCallback(() => setShowLivePreview(false), [])

  const handleIframeLoad = useCallback(() => {
    setIframeReady(true)
    streamDraftUpdate()
  }, [streamDraftUpdate])

  return {
    showLivePreview,
    toggleLivePreview,
    panelProps: {
      iframeReady,
      previewView,
      setPreviewView,
      previewDevice,
      setPreviewDevice,
      computedPreviewUrl,
      iframeRef,
      onClosePreview: closePreview,
      previewTargetUrl,
      setPreviewTargetUrl,
      previewToken,
      onFetchPreviewToken: fetchPreviewToken,
      onIframeLoad: handleIframeLoad,
    },
  }
}
