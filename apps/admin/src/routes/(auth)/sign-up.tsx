import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignUp } from '@/features/auth/sign-up'
import { authClient } from '@/lib/auth-client'
import { getBootstrapStatus } from '@/lib/bootstrap'

const searchSchema = z.object({
  onboarding: z.coerce.boolean().optional(),
  redirect: z.string().optional(),
})

export const Route = createFileRoute('/(auth)/sign-up')({
  beforeLoad: async () => {
    const bootstrapStatus = await getBootstrapStatus()

    if (!bootstrapStatus.needsOnboarding) {
      const { data: session } = await authClient.getSession()

      if (session) {
        throw redirect({ to: '/' })
      }

      throw redirect({ to: '/sign-in' })
    }
  },
  component: SignUp,
  validateSearch: searchSchema,
})
