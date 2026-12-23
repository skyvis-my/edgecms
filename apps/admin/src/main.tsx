import { registerQueryClient } from '@/lib/query-client'
import { createSessionExpiryHandler } from '@/lib/session-expiry'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import { ApiClientError } from '@/lib/api-error'
import { isAccessTokenClassError } from '@/lib/eden-client'
import { authClient, signOut } from '@/lib/auth-client'
import { handleServerError } from '@/lib/handle-server-error'
import { shouldRetryQuery } from '@/lib/query-retry'
import { AppErrorBoundary } from '@/components/app-error-boundary'
import { logger } from '@/lib/logger'
import { enableNavigationViewTransitions } from '@/lib/navigation-transitions'
import { DirectionProvider } from './context/direction-provider'
import { FontProvider } from './context/font-provider'
import { ThemeProvider } from './context/theme-provider'
import { routeTree } from './routeTree.gen'
import './styles/index.css'

const isApiStatusError = (error: unknown, status: number) =>
  error instanceof ApiClientError && error.status === status

// Lazy sonner: the entry chunk must not statically pull sonner-vendor for
// error paths that may never fire (W4-05R F2 parity). First toast pays one
// chunk load; subsequent calls reuse the module cache.
async function showErrorToast(
  message: string,
  options?: { id?: string; description?: string }
): Promise<void> {
  const { toast } = await import('sonner')
  toast.error(message, options as never)
}

// R9 P1-24 + P2-42 (MAIN parity): one deduped session-expiry flow shared
// by query AND mutation caches (mutations previously only toasted).
const handleSessionExpiry = createSessionExpiryHandler({
  signOut,
  probeSession: () => authClient.getSession(),
  notify: () => {
    void showErrorToast('Session expired!')
  },
  onSignedOut: () => {
    const loc = router.history.location as {
      href?: string
      pathname?: string
      searchStr?: string
      hash?: string
    }
    const redirect =
      typeof loc.href === 'string' && loc.href.startsWith('/')
        ? loc.href
        : `${loc.pathname ?? '/'}${loc.searchStr ?? ''}${loc.hash ?? ''}`
    void router.navigate({ to: '/sign-in', search: { redirect } })
  },
})

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        if (import.meta.env.DEV) logger.info({ failureCount, error })

        // R35 P2-28b: port MAIN shouldRetryQuery — deterministic 4xx must
        // never retry (was: up to 4 retries on 400/404/409/422).
        if (import.meta.env.DEV) return false
        return shouldRetryQuery(failureCount, error)
      },
      refetchOnWindowFocus: false,
      staleTime: 30_000,
      gcTime: 30 * 60 * 1000,
    },
    mutations: {
      onError: (error) => {
        handleServerError(error)

        if (isApiStatusError(error, 304)) {
          void showErrorToast('Content not modified!')
        }
      },
    },
  },
  mutationCache: new MutationCache({
    onError: (error) => {
      if (isApiStatusError(error, 401) && !isAccessTokenClassError(error)) {
        handleSessionExpiry()
      }
    },
  }),
  queryCache: new QueryCache({
    onError: (error, query) => {
      // R7 P2 (MAIN parity): token-class 401s (JWT_INVALID / JWT_REQUIRED /
      // TOKEN_STALE) are retried cookie-only by eden-client; a surfaced one
      // must not sign out a healthy cookie session.
      if (isApiStatusError(error, 401) && !isAccessTokenClassError(error)) {
        handleSessionExpiry()
      }
      if (isApiStatusError(error, 500)) {
        void showErrorToast('Internal Server Error!')
        // R9 P2-42: only a query rendered in the tree may hijack navigation.
        if (import.meta.env.PROD && query.observers.length > 0) {
          router.navigate({ to: '/500' })
        }
      }
      if (isApiStatusError(error, 403) && (error as ApiClientError).code === 'MFA_REQUIRED') {
        void showErrorToast('This workspace requires two-factor authentication.', {
          id: 'mfa-required',
          description: 'Set it up in your profile to continue.',
        })
        // R36 BX: background 403s are scoped feedback, not route hijack
        // (mirrors the generic-403 observers guard below).
        if (query.observers.length > 0) {
          router.navigate({ to: '/settings' })
        }
      } else if (isApiStatusError(error, 403)) {
        void showErrorToast('You do not have permission to access this resource.')
        // R38 P1-9: never hijack navigation on a query 403 (SAAS parity) —
        // an observed query such as preview-origins would yank the editor
        // out of the entry form and lose unsaved edits.
      }
    },
  }),
})

registerQueryClient(queryClient)

const router = createRouter({
  ...(import.meta.env.BASE_URL === '/cms/' ? { basepath: '/cms' } : {}),
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 30_000,
})

if (
  typeof window !== 'undefined' &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches
) {
  enableNavigationViewTransitions(router)
}

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

const rootElement = document.getElementById('root') as HTMLElement
if (!rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement)
  root.render(
    <StrictMode>
      <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <FontProvider>
            <DirectionProvider>
              <RouterProvider router={router} />
            </DirectionProvider>
          </FontProvider>
        </ThemeProvider>
      </QueryClientProvider>
      </AppErrorBoundary>
    </StrictMode>
  )
}
