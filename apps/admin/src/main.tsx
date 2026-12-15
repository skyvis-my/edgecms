import { registerQueryClient } from '@/lib/query-client'
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRouter, RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import { ApiClientError } from '@/lib/api-error'
import { signOut } from '@/lib/auth-client'
import { handleServerError } from '@/lib/handle-server-error'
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

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        if (import.meta.env.DEV) logger.info({ failureCount, error })

        if (failureCount >= 0 && import.meta.env.DEV) return false
        if (failureCount > 3 && import.meta.env.PROD) return false

        return !(error instanceof ApiClientError && [401, 403].includes(error.status ?? 0))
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
  queryCache: new QueryCache({
    onError: (error) => {
      if (isApiStatusError(error, 401)) {
        void showErrorToast('Session expired!')
        signOut().then(() => {
          const redirect = `${router.history.location.href}`
          router.navigate({ to: '/sign-in', search: { redirect } })
        })
      }
      if (isApiStatusError(error, 500)) {
        void showErrorToast('Internal Server Error!')
        if (import.meta.env.PROD) {
          router.navigate({ to: '/500' })
        }
      }
      if (isApiStatusError(error, 403) && (error as ApiClientError).code === 'MFA_REQUIRED') {
        void showErrorToast('This workspace requires two-factor authentication.', {
          id: 'mfa-required',
          description: 'Set it up in your profile to continue.',
        })
        router.navigate({ to: '/settings' })
      } else if (isApiStatusError(error, 403)) {
        void showErrorToast('You do not have permission to access this resource.')
        router.navigate({ to: '/403' })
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
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <FontProvider>
            <DirectionProvider>
              <RouterProvider router={router} />
            </DirectionProvider>
          </FontProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </StrictMode>
  )
}
