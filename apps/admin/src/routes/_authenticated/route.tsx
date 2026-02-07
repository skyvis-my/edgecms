import { createFileRoute, redirect } from '@tanstack/react-router'
import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { authClient } from '@/lib/auth-client'
import { getBootstrapStatus } from '@/lib/bootstrap'

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ location }) => {
    const bootstrapStatus = await getBootstrapStatus()

    if (bootstrapStatus.needsOnboarding) {
      throw redirect({
        to: '/sign-up',
        search: {
          onboarding: true,
          redirect: location.href,
        },
      })
    }

    const { data: session } = await authClient.getSession()

    if (!session) {
      throw redirect({
        to: '/sign-in',
        search: {
          redirect: location.href,
        },
      })
    }

    return {
      user: session.user,
      session: session.session,
    }
  },
  component: AuthenticatedLayout,
})
