import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignIn } from '@/features/auth/sign-in'
import { getBootstrapStatus } from '@/lib/bootstrap'
import { redirectSearchSchema } from '@/lib/redirect-search-schema'

const searchSchema = z.object({
  // `.catch(undefined)` keeps a hostile or malformed value from failing route
  // matching; the shared same-origin rule in `@/lib/redirect` decides whether
  // it is used (it also runs again in the form before navigation).
  redirect: redirectSearchSchema.optional().catch(undefined),
})

export { buildRelativeRedirect } from '@/lib/redirect'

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
