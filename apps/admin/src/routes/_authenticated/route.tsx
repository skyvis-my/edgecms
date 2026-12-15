import { bindQueryActor } from '@/lib/query-client'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'
import { RoutePending } from '@/components/route-pending'
import { getSessionIfNeeded } from '@/lib/auth-client'
import { ensureAccessToken } from '@/lib/access-token'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { buildRelativeRedirect } from '@/lib/redirect'

const AuthenticatedLayout = lazy(() =>
  import('@/components/layout/authenticated-layout').then((module) => ({
    default: module.AuthenticatedLayout,
  }))
)

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ location }) => {
    const { data: session } = await getSessionIfNeeded()

    if (!session) {
      throw redirect({
        to: '/sign-in',
        search: {
          redirect: buildRelativeRedirect(location),
        },
      })
    }

    // Prefetch the stateless RBAC token so admin API calls skip D1 reads.
    // Best-effort: failures fall back to cookie-session requests.
    bindQueryActor(session.user.id, session.user.role)
    try {
      // Home can render its cached view while the optional bearer token warms.
      // Its first reads can use the authenticated session cookie.
      const home = location.pathname === '/'
      const prefetch = ensureAccessToken(home ? null : getCurrentTenantSlug())
      if (home) void prefetch.catch(() => {})
      else await prefetch
    } catch {
      // Ignore prefetch failures
    }

    return {
      user: session.user,
      session: session.session,
    }
  },
  component: function AuthenticatedRoute() {
    const { user } = Route.useRouteContext()
    return (
      <Suspense fallback={<RoutePending />}>
        <AuthenticatedLayout user={user} />
      </Suspense>
    )
  },
})
