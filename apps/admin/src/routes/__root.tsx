import type { QueryClient } from '@tanstack/react-query'
import { ReactQueryDevtools } from '@tanstack/react-query-devtools'
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router'
import { TanStackRouterDevtools } from '@tanstack/react-router-devtools'
import { lazy, Suspense, useEffect, useState } from 'react'
import { NavigationProgress } from '@/components/navigation-progress'
import { Toaster } from '@/components/ui/sonner'
import { GeneralError } from '@/features/errors/general-error'
import { NotFoundError } from '@/features/errors/not-found-error'

const LazyCommandPalette = lazy(() =>
  import('@/features/ai/components/command-palette').then((module) => ({
    default: module.CommandPalette,
  }))
)

function DeferredCommandPalette() {
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    const run = () => setEnabled(true)
    if (typeof window === 'undefined') return

    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(run, { timeout: 1500 })
      return () => window.cancelIdleCallback(id)
    }

    const timeoutId = globalThis.setTimeout(run, 500)
    return () => globalThis.clearTimeout(timeoutId)
  }, [])

  if (!enabled) return null

  return (
    <Suspense fallback={null}>
      <LazyCommandPalette />
    </Suspense>
  )
}

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  component: () => {
    return (
      <>
        <NavigationProgress />
        <Outlet />
        <DeferredCommandPalette />
        <Toaster duration={5000} />
        {import.meta.env.MODE === 'development' && (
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
})
