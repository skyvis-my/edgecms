import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'
import { SignIn } from '@/features/auth/sign-in'
import { getBootstrapStatus } from '@/lib/bootstrap'

export const redirectSearchSchema = z
  .string()
  .refine(
    (v) =>
      v.startsWith('/') &&
      !v.startsWith('//') &&
      !v.startsWith('/\\') &&
      !/[\u0000-\u001f]/.test(v),
    { message: 'redirect must be a same-origin relative path' }
  )

const searchSchema = z.object({
  // `.catch(undefined)` keeps a hostile or malformed value from failing route
  // matching; the relative-only rule above still decides whether it is used.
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
    if (bootstrapStatus.needsOnboarding) {
      throw redirect({ to: '/sign-up', search: { onboarding: true } })
    }
  },
  component: SignIn,
  validateSearch: searchSchema,
})
