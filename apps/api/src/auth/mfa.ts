import type { Env } from '@/env'
import { resolveAuthPolicies } from './auth-policies'
import { hasSuperAdminRole, isSuperAdminUser } from './super-admin'


export const MFA_REQUIRED_CODE = 'MFA_REQUIRED'

export const MFA_REQUIRED_MESSAGE =
  'Multi-factor authentication is required. Set up two-factor authentication in your profile, or sign in again with your authenticator code.'

const MFA_VERIFIED_FLAGS: ReadonlySet<unknown> = new Set([true, 1])

export function isMfaVerifiedSession(session: unknown): boolean {
  const inner = (session as { session?: { mfaVerified?: unknown } } | null | undefined)?.session
  return MFA_VERIFIED_FLAGS.has(inner?.mfaVerified)
}

export function isSuperAdminMissingMfa(
  input: {
    email?: string | null
    emailVerified?: boolean | null
    userRole?: unknown
    sessionRole?: unknown
    mfaVerified: boolean
  },
  env: Partial<Env>
): boolean {
  if (input.mfaVerified) return false
  if (!resolveAuthPolicies(env).requireMfaForSuperAdmins) return false
  return (
    hasSuperAdminRole(input.sessionRole) ||
    isSuperAdminUser(
      { email: input.email, emailVerified: input.emailVerified, role: input.userRole },
      env
    )
  )
}
