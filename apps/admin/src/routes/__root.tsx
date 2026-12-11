import { lazy, Suspense } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { ReactQueryDevtools } from '@tanstack/react-query-devtools'
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router'
import { TanStackRouterDevtools } from '@tanstack/react-router-devtools'
import { NavigationProgress } from '@/components/navigation-progress'
import { RoutePending } from '@/components/route-pending'
import { GeneralError } from '@/features/errors/general-error'
import { NotFoundError } from '@/features/errors/not-found-error'

// Lazy Toaster: sonner stays out of the entry preload graph (W4-05R F2);
// the chunk loads right after first paint and toasts rendered afterwards.
const LazyToaster = lazy(() =>
  import('@/components/ui/sonner').then((m) => ({ default: m.Toaster }))
)

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: () => {
    const showDevtools =
      import.meta.env.MODE === 'development' &&
      import.meta.env.VITE_DISABLE_DEVTOOLS !== 'true' &&
      (typeof window === 'undefined' || !window.navigator?.webdriver)

    return (
      <>
        <NavigationProgress />
        <Outlet />
        <Suspense fallback={null}>
          <LazyToaster duration={5000} />
        </Suspense>
        {showDevtools && (
          <>
            <ReactQueryDevtools buttonPosition='bottom-left' />
            <TanStackRouterDevtools position='bottom-right' />
          </>
        )}
      </>
    )
  },
  notFoundComponent: NotFoundError,
  errorComponent: GeneralError,
  // Root pending fallback: used by any route without its own pendingComponent
  // while loaders/lazy chunks resolve (see defaultPendingMs in main.tsx).
  pendingComponent: RoutePending,
})
