import { bindQueryActor } from '@/lib/query-client'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'
import { getSessionIfNeeded } from '@/lib/auth-client'
import { ensureAccessToken } from '@/lib/access-token'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { redirectPathFromLocation } from '@/lib/safe-redirect-path'

const AuthenticatedLayout = lazy(() =>
  import('@/components/layout/authenticated-layout').then((module) => ({
    default: module.AuthenticatedLayout,
  }))
)

function AuthenticatedRoute() {
  return (
    <Suspense
      fallback={
        <div className='flex h-svh items-center justify-center'>
          <div className='h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-primary' />
        </div>
      }
    >
      <AuthenticatedLayout />
    </Suspense>
  )
}

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ location }) => {
    const { data: session } = await getSessionIfNeeded()

    if (!session) {
      throw redirect({
        to: '/sign-in',
        search: {
          redirect: redirectPathFromLocation(location),
        },
      })
    }

    bindQueryActor(session.user.id, session.user.role)
    try {
      // Render Home from cache while the optional bearer token warms.
      const home = location.pathname === '/'
      const prefetch = ensureAccessToken(home ? null : getCurrentTenantSlug())
      if (home) void prefetch.catch(() => {})
      else await prefetch
    } catch {
    }

    return {
      user: session.user,
      session: session.session,
    }
  },
  component: AuthenticatedRoute,
})
