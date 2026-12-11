import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignUp } from '@/features/auth/sign-up'
import { getSessionIfNeeded } from '@/lib/auth-client'
import { redirectSearchSchema } from '@/lib/redirect-search-schema'

const searchSchema = z.object({
  onboarding: z.coerce.boolean().optional(),
  // Nothing consumes `redirect` on this route today (sign-up always lands on
  // '/'), but it is declared here for future post-registration handoff, so it
  // is validated through the shared same-origin rule instead of left raw.
  // `.catch(undefined)` keeps hostile values from failing route matching.
  redirect: redirectSearchSchema.optional().catch(undefined),
})

export const Route = createFileRoute('/(auth)/sign-up')({
  beforeLoad: async () => {
    const { data: session } = await getSessionIfNeeded()
    if (session) {
      throw redirect({ to: '/' })
    }
  },
  component: SignUp,
  validateSearch: searchSchema,
})
