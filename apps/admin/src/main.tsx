import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import { AppErrorBoundary } from '@/components/app-error-boundary'
import { GeneralError } from '@/features/errors/general-error'
import { ApiClientError } from '@/lib/api-error'
import { signOut } from '@/lib/auth-client'
import { isAccessTokenClassError } from '@/lib/eden-client'
import { handleServerError } from '@/lib/handle-server-error'
import { logger } from '@/lib/logger'
import { enableNavigationViewTransitions } from '@/lib/navigation-transitions'
import { registerQueryClient } from '@/lib/query-client'
import { shouldRetryQuery } from '@/lib/query-retry'
import { createSessionExpiryHandler } from '@/lib/session-expiry'
import { buildRelativeRedirect } from '@/lib/redirect'

// Lazy sonner: the entry chunk must not statically pull sonner-vendor for
// error paths that may never fire (W4-05R F2). First toast pays one chunk
// load; subsequent calls reuse the module cache.
async function showErrorToast(message: string): Promise<void> {
  const { toast } = await import('sonner')
  toast.error(message)
}
import { DirectionProvider } from './context/direction-provider'
import { FontProvider } from './context/font-provider'
import { ThemeProvider } from './context/theme-provider'
// Generated Routes
import { routeTree } from './routeTree.gen'
// Styles
import './styles/index.css'

const isApiStatusError = (error: unknown, status: number) =>
  error instanceof ApiClientError && error.status === status

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        if (import.meta.env.DEV) logger.info({ failureCount, error })

        // No retries in dev (fast feedback); in prod retry only transient
        // network/5xx failures, at most twice. 4xx never retries.
        if (import.meta.env.DEV) return false
        return shouldRetryQuery(failureCount, error)
      },
      refetchOnWindowFocus: import.meta.env.PROD,
      staleTime: 10 * 1000, // 10s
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
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (isApiStatusError(error, 401) && !isAccessTokenClassError(error)) {
        // Session-level unauthorized only: token-class 401s (JWT_INVALID /
        // JWT_REQUIRED / TOKEN_STALE) are already retried cookie-or-fresh by
        // eden-client, and a still-failing bearer is not proof the cookie
        // session died. Hard-signing out on those discards in-flight work.
        // Dedupe: concurrent 401s from one expired session must produce a
        // single toast + signOut + redirect, not one per failing query.
        handleSessionExpiry()
      }
      if (isApiStatusError(error, 500)) {
        void showErrorToast('Internal Server Error!')
        // Only a query rendered in the tree may hijack navigation (same
        // rule as 403 below): background 500s (preload, viewport intent,
        // post-mutation invalidation refetches) are scoped failures, and
        // yanking the user to /500 mid-work destroys the very state the
        // failing call was trying to protect.
        if (import.meta.env.PROD && query.observers.length > 0) {
          router.navigate({ to: '/500' })
        }
      }
      if (isApiStatusError(error, 403)) {
        void showErrorToast('You do not have permission to access this resource.')
        // Only a query rendered in the tree may hijack navigation. Background
        // fetches (intent/viewport preloads, refetch-on-focus, post-mutation
        // invalidation) have zero observers: their 403 is scoped feedback, not
        // a route-level denial, and navigating would yank the user out of
        // in-progress work. Server membership stays the authority.
        if (query.observers.length > 0) {
          router.navigate({ to: '/403' })
        }
      }
    },
  }),
})

// One session-expiry flow per burst of concurrent 401s. Sign-out also clears
// the query cache (see lib/auth-client) so the next user never sees stale data.
const handleSessionExpiry = createSessionExpiryHandler({
  signOut,
  notify: () => void showErrorToast('Session expired!'),
  onSignedOut: () => {
    const redirect = buildRelativeRedirect(router.history.location)
    router.navigate({ to: '/sign-in', search: { redirect } })
  },
})

// Expose the client to non-React modules (tenant switch / sign-out cache clearing).
registerQueryClient(queryClient)

// Create a new router instance
const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  // Avoid repeated network churn when users hover/focus the same links frequently.
  defaultPreloadStaleTime: 30_000,
  // Route-level safety net: any route without its own errorComponent renders
  // GeneralError instead of crashing the tree.
  defaultErrorComponent: GeneralError,
  // Show the root pending fallback quickly on slow loader/lazy-chunk loads,
  // and keep it visible long enough to avoid a flash.
  defaultPendingMs: 200,
  defaultPendingMinMs: 300,
})

if (
  typeof window !== 'undefined' &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches
) {
  enableNavigationViewTransitions(router)
}

// Register the router instance for type safety
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

// Render the app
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
