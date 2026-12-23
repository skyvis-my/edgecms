import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { edenGet, edenPost } from '@/lib/eden-client'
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
    const url = new URL(rawUrl, getWindowOrigin())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    // R6 P1 (MAIN parity): an explicitly supplied but EMPTY allowlist
    // (tenant config unavailable) must fail closed, never any-origin.
    if (allowedOrigins !== undefined && !allowedOrigins.includes(url.origin)) {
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
    // corsOrigin is a comma-separated list; parse each entry.
    for (const part of candidate.split(',')) {
      const single = part.trim()
      if (!single) continue
      try {
        const parsed = new URL(single)
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
          if (!origins.includes(parsed.origin)) origins.push(parsed.origin)
        }
      } catch {
        // Not a URL (for example "*"): contributes no allowed origin.
      }
    }
  }
  return origins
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
  const [previewMintedOrigin, setPreviewMintedOrigin] = useState<string | null>(null)
  const [previewDevice, setPreviewDevice] = useState<PreviewDevice>('desktop')
  const [previewView, setPreviewView] = useState<PreviewView>('iframe')
  const [iframeReady, setIframeReady] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  // The preview target must be the tenant's own front-end, not whatever is typed
  // into the target box. Loaded only while the preview pane is open.
  const tenantPreviewConfig = useQuery({
    queryKey: ['tenant-preview-config', tenantSlug],
    queryFn: ({ signal }) =>
      edenGet<TenantPreviewConfig>(`/admin/tenants/${encodeURIComponent(tenantSlug)}/preview-origins`, { signal }),
    enabled: showLivePreview && !!tenantSlug && tenantSlug !== 'default',
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const tenantPreviewOrigins = useMemo(
    () => collectTenantPreviewOrigins(tenantPreviewConfig.data),
    [tenantPreviewConfig.data]
  )
  // R6 P1 (MAIN parity): real tenants fail closed on empty origins; the
  // synthetic 'default' tenant (no config route) keeps any-origin.
  const previewAllowedOrigins =
    tenantSlug && tenantSlug !== 'default' ? tenantPreviewOrigins : undefined

  const fetchPreviewToken = useCallback(async () => {
    if (!tenantSlug) return
    let allowedOrigins = previewAllowedOrigins
    if (tenantSlug && tenantSlug !== 'default' && !tenantPreviewConfig.isSuccess) {
      const fresh = await tenantPreviewConfig.refetch().catch(() => null)
      if (fresh?.data) allowedOrigins = collectTenantPreviewOrigins(fresh.data)
    }
    const mintedOrigin = getPreviewTargetOrigin(previewTargetUrl, allowedOrigins)
    if (!mintedOrigin) {
      logger.warn('Preview target URL must be a valid http(s) URL on the tenant front-end')
      return
    }
    try {
      // Shared client supplies the CSRF header the mint route requires;
      // a raw fetch fails the CSRF gate silently (MAIN parity).
      const data = await edenPost<{ token: string }>(
        `/tenants/${encodeURIComponent(tenantSlug)}/public/preview-token`,
        {
          tenantSlug,
          entrySlug: getSlugValue() || entry?.slug || 'draft-entry',
          entryId: entry?.id,
          collectionSlug,
          previewUrl: previewTargetUrl,
          ttlSeconds: PREVIEW_TOKEN_TTL_SECONDS,
        }
      )
      setPreviewToken(data.token)
      setPreviewMintedOrigin(mintedOrigin)
    } catch (err) {
      logger.warn('Failed to fetch preview token', err)
    }
  }, [tenantSlug, getSlugValue, entry?.slug, entry?.id, collectionSlug, previewTargetUrl, previewAllowedOrigins, tenantPreviewConfig])

  const toggleLivePreview = () => {
    setShowLivePreview((prev) => {
      const next = !prev
      if (next && !previewToken) {
        void fetchPreviewToken()
      }
      return next
    })
  }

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

  // Delivery is pinned twice over: the target must be an origin the tenant owns,
  // and it must still be the origin the token was minted for.
  const previewOrigin = useMemo(() => {
    const current = getPreviewTargetOrigin(previewTargetUrl, previewAllowedOrigins)
    if (!current) return null
    if (previewToken && previewMintedOrigin !== current) return null
    return current
  }, [previewTargetUrl, tenantPreviewOrigins, previewToken, previewMintedOrigin])

  const computedPreviewUrl = useMemo(() => {
    if (!previewOrigin) return ''
    return buildPreviewUrl({
      previewTargetUrl,
      previewToken,
      tenantSlug,
      slug: formValues?.slug || entry?.slug,
    })
  }, [previewTargetUrl, previewToken, tenantSlug, formValues, entry?.slug, previewOrigin])

  const streamDraftUpdate = useCallback(() => {
    if (!previewOrigin || !iframeRef.current?.contentWindow) return

    sendDraftPreviewUpdate(iframeRef.current.contentWindow, getPayload(), {
      token: previewToken ?? undefined,
      targetOrigin: previewOrigin,
    })
  }, [getPayload, previewToken, previewOrigin])

  // Per-keystroke streaming lives in the entry form's PreviewStreamEffect
  // (mounted only while the pane is open) so this hook needs no whole-form
  // subscription; formValues carries only the slug for the preview URL.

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

  const closePreview = useCallback(() => setShowLivePreview(false), [])

  const handleIframeLoad = useCallback(() => {
    setIframeReady(true)
    streamDraftUpdate()
  }, [streamDraftUpdate])

  return {
    showLivePreview,
    toggleLivePreview,
    streamDraftUpdate,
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
      setPreviewTargetUrl: handlePreviewTargetUrlChange,
      previewToken,
      onFetchPreviewToken: fetchPreviewToken,
      onIframeLoad: handleIframeLoad,
    },
  }
}
