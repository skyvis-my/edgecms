import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignIn } from '@/features/auth/sign-in'
import { getBootstrapStatus } from '@/lib/bootstrap'

const searchSchema = z.object({
  redirect: z
    .string()
    .refine(
      (v) =>
        v.startsWith('/') &&
        !v.startsWith('//') &&
        !v.startsWith('/\\') &&
        !/[\u0000-\u001f]/.test(v),
      { message: 'redirect must be a same-origin relative path' }
    )
    .optional(),
})

export const Route = createFileRoute('/(auth)/sign-in')({
  beforeLoad: async () => {
    const bootstrapStatus = await getBootstrapStatus()
    if (bootstrapStatus.needsOnboarding) {
      throw redirect({ to: '/sign-up', search: { onboarding: true } })
    }
  },
  component: SignIn,
  validateSearch: searchSchema,
})
