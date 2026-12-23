import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { ResetPassword } from '@/features/auth/reset-password'

const searchSchema = z.object({
  token: z.string().optional().catch(undefined),
})

export const Route = createFileRoute('/(auth)/reset-password')({
  validateSearch: searchSchema,
  component: function ResetPasswordRoute() {
    const { token: searchToken } = Route.useSearch()
    // PE-240: reset tokens now ride the fragment (#token=) so they stay
    // out of access logs and browser history; ?token= still accepted
    // for links mailed before the switch.
    const hashToken =
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.hash.replace(/^#/, '')).get('token')
        : null
    const token = searchToken ?? hashToken ?? undefined
    return <ResetPassword token={token} />
  },
})
