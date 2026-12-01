import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignIn } from '@/features/auth/sign-in'
import { getBootstrapStatus } from '@/lib/bootstrap'
import { redirectSearchSchema } from '@/lib/redirect'

const searchSchema = z.object({
  // `.catch(undefined)` keeps a hostile or malformed value from failing route
  // matching; the shared same-origin rule in `@/lib/redirect` decides whether
  // it is used (it also runs again in the form before navigation).
  redirect: redirectSearchSchema.optional().catch(undefined),
})

/**
 * Builds the `redirect` search param — always a same-origin relative path.
 * `location.href` is absolute and can never satisfy `redirectSearchSchema`, so
 * callers must not pass it: that silently broke "return to the page you were on"
 * after session expiry.
 */
export function buildRelativeRedirect(location: {
  pathname?: string
  search?: unknown
  hash?: unknown
  href?: string
}): string {
  const pathname = typeof location.pathname === 'string' ? location.pathname : ''
  const search = typeof location.search === 'string' ? location.search : ''
  const hash = typeof location.hash === 'string' ? location.hash : ''
  if (pathname.startsWith('/')) {
    return `${pathname}${search}${hash}`
  }

  const rawHref = typeof location.href === 'string' ? location.href.trim() : ''
  // Protocol-relative already escapes the origin; there is no safe relative form.
  if (!rawHref || rawHref.startsWith('//')) return ''

  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    const url = new URL(rawHref, base)
    if (!url.pathname.startsWith('/')) return ''
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return ''
  }
}

export const Route = createFileRoute('/(auth)/sign-in')({
  beforeLoad: async () => {
    const bootstrapStatus = await getBootstrapStatus()
    // Only a CONFIRMED empty instance redirects to onboarding. An 'unknown'
    // outcome (5xx / offline / aborted probe) is "could not look", not
    // "needs setup": redirecting on it hid the real sign-in page from every
    // existing user during a bootstrap outage. First-run stays reachable via
    // the confirmed path and the sign-in page's explicit setup affordance.
    if (bootstrapStatus.outcome === 'needs-onboarding') {
      throw redirect({ to: '/sign-up', search: { onboarding: true } })
    }
    return { bootstrapUnavailable: bootstrapStatus.outcome === 'unknown' }
  },
  component: function SignInRoute() {
    const { bootstrapUnavailable } = Route.useRouteContext()
    return <SignIn bootstrapUnavailable={bootstrapUnavailable} />
  },
  validateSearch: searchSchema,
})
