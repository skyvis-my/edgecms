import * as React from 'react'

export const EDGECMS_PREVIEW_MESSAGE_TYPE = 'EDGECMS_PREVIEW_UPDATE'
export const EDGECMS_PREVIEW_READY_TYPE = 'EDGECMS_PREVIEW_READY'

export type PreviewMessagePayload<T = unknown> = {
  type: typeof EDGECMS_PREVIEW_MESSAGE_TYPE
  token?: string | undefined
  payload: T
}

export type ReadyMessagePayload = {
  type: typeof EDGECMS_PREVIEW_READY_TYPE
}

export type ListenPreviewOptions = {
  allowedOrigin?: string | undefined
  token?: string | undefined
  /** Widens the handshake to every origin. Off by default; see `resolveOrigin`. */
  allowAnyOrigin?: boolean | undefined
}

export type SendPreviewOptions = {
  targetOrigin?: string | undefined
  token?: string | undefined
  /** Widens delivery to every origin. Off by default; see `resolveOrigin`. */
  allowAnyOrigin?: boolean | undefined
}

export type ReadyNotificationOptions = {
  allowAnyOrigin?: boolean | undefined
}

const ANY_ORIGIN = '*'

/**
 * Unnamed origins fail closed: draft bodies and signed preview tokens must never be
 * broadcast to, or trusted from, whichever window happens to be listening, so `'*'` is
 * reachable only through the greppable `allowAnyOrigin: true` opt-in.
 */
function resolveOrigin(
  explicitOrigin: string | undefined,
  allowAnyOrigin: boolean | undefined,
  label: 'targetOrigin' | 'allowedOrigin'
): string {
  const origin = typeof explicitOrigin === 'string' ? explicitOrigin.trim() : ''
  if (origin !== ANY_ORIGIN && origin !== '') return origin

  if (allowAnyOrigin !== true) {
    throw new Error(
      `@edgecms/client: ${label} is ${origin === '' ? 'missing' : `the wildcard '${ANY_ORIGIN}'`}. ` +
        `Live draft content and preview tokens would cross origins, so the handshake is refused. ` +
        `Pass an explicit origin, or set allowAnyOrigin: true to opt in deliberately.`
    )
  }
  return ANY_ORIGIN
}

/**
 * Sends a live draft update from the host window (e.g. EdgeCMS Admin) to a target preview iframe window.
 * Throws unless `options.targetOrigin` names one origin (or `allowAnyOrigin: true` is set).
 */
export function sendDraftPreviewUpdate<T = unknown>(
  targetWindow: Window,
  payload: T,
  options?: SendPreviewOptions
): void {
  if (!targetWindow || typeof targetWindow.postMessage !== 'function') return

  const targetOrigin = resolveOrigin(options?.targetOrigin, options?.allowAnyOrigin, 'targetOrigin')

  const message: PreviewMessagePayload<T> = {
    type: EDGECMS_PREVIEW_MESSAGE_TYPE,
    token: options?.token,
    payload,
  }

  targetWindow.postMessage(message, targetOrigin)
}

/**
 * Sends a ready notification from the preview iframe to the host window.
 * Throws unless `targetOrigin` names one origin (or `options.allowAnyOrigin: true` is set).
 * The `window.parent` default resolves lazily so a zero-arg call in a windowless
 * runtime (SSR, bare Node) is a silent no-op instead of a ReferenceError.
 */
export function sendPreviewReadyNotification(
  targetWindow?: Window,
  targetOrigin?: string | undefined,
  options?: ReadyNotificationOptions
): void {
  const host =
    targetWindow === undefined && typeof window !== 'undefined' ? window.parent : targetWindow
  if (
    !host ||
    (typeof window !== 'undefined' && host === window) ||
    typeof host.postMessage !== 'function'
  ) return

  const resolvedOrigin = resolveOrigin(targetOrigin, options?.allowAnyOrigin, 'targetOrigin')

  const message: ReadyMessagePayload = {
    type: EDGECMS_PREVIEW_READY_TYPE,
  }

  host.postMessage(message, resolvedOrigin)
}

/**
 * Subscribes to live draft updates sent via window.postMessage.
 * Returns an unsubscribe cleanup function.
 * Throws unless `options.allowedOrigin` names one origin (or `allowAnyOrigin: true` is set).
 */
export function listenToDraftPreview<T = unknown>(
  callback: (data: T) => void,
  options?: ListenPreviewOptions
): () => void {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const allowedOrigin = resolveOrigin(options?.allowedOrigin, options?.allowAnyOrigin, 'allowedOrigin')

  const handleMessage = (event: MessageEvent) => {
    if (allowedOrigin !== ANY_ORIGIN && event.origin !== allowedOrigin) {
      return
    }

    const data = event.data as PreviewMessagePayload<T> | undefined
    if (!data || typeof data !== 'object') return

    if (data.type === EDGECMS_PREVIEW_MESSAGE_TYPE) {
      if (options?.token && data.token !== options.token) {
        return
      }
      callback(data.payload)
    }
  }

  window.addEventListener('message', handleMessage)

  // Notify parent window that preview listener is initialized and ready
  sendPreviewReadyNotification(window.parent, options?.allowedOrigin, {
    allowAnyOrigin: options?.allowAnyOrigin,
  })

  return () => {
    window.removeEventListener('message', handleMessage)
  }
}

/**
 * React hook for consuming live draft preview updates in embedded preview components/pages.
 */
export function useDraftPreview<T = unknown>(
  initialData?: T,
  options?: ListenPreviewOptions
): { data: T | undefined; isPreview: boolean } {
  const [data, setData] = React.useState<T | undefined>(initialData)
  const [isPreview, setIsPreview] = React.useState<boolean>(false)

  React.useEffect(() => {
    if (initialData !== undefined) {
      setData(initialData)
    }
  }, [initialData])

  React.useEffect(() => {
    const unsubscribe = listenToDraftPreview<T>((draft) => {
      setIsPreview(true)
      setData(draft)
    }, options)

    return unsubscribe
  }, [options?.allowedOrigin, options?.token, options?.allowAnyOrigin])

  return { data, isPreview }
}
