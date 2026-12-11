import { APIError } from 'better-auth/api'
import type { Database } from '@/database/db'
import { usersRepository } from '@/users/users.repository'
import type { SignupPolicy } from './auth-policies'
function isListedSuperAdminEmail(email: string, superAdminEmails: string[]): boolean {
  const normalized = email.trim().toLowerCase()
  return superAdminEmails.some((listed) => listed.trim().toLowerCase() === normalized)
}

/**
 * MAIN-adapted port of the SaaS signup policy. MAIN has no invites subsystem
 * yet, so 'invite-only' currently rejects every non-bootstrap signup with
 * INVITE_REQUIRED (fail-safe; porting invitesService + schema is a follow-up
 * ticket). The security core matches SaaS: default non-dev policy is not
 * 'open', the first user bootstraps, and super-admin-listed addresses cannot
 * be claimed by an unverified password signup.
 */

function rejectSignup(code: string, message: string): never {
  throw new APIError('FORBIDDEN', { code, message })
}

export function enforceSuperAdminEmailSignup(input: {
  email: string
  superAdminEmails: string[]
  emailVerified: boolean
  verificationEnforced: boolean
}): void {
  if (input.emailVerified || input.verificationEnforced) return
  if (!isListedSuperAdminEmail(input.email, input.superAdminEmails)) return
  rejectSignup(
    'SUPER_ADMIN_EMAIL_UNVERIFIED',
    'This address is reserved for a super-admin and needs email verification, which is not configured. Sign in with a verified identity provider or ask the operator to configure an email sender.'
  )
}

export async function enforceSignupPolicy(
  db: Database,
  input: {
    policy: SignupPolicy
    email: string
  }
): Promise<void> {
  if (input.policy === 'open') return
  // LIMIT 1 existence probe (W5-01 P3): COUNT(*) aggregates the whole user
  // table to answer a yes/no bootstrap question on an unauthenticated path.
  if (!(await usersRepository.hasAnyUser(db))) return

  if (input.policy === 'disabled') {
    rejectSignup('SIGNUP_DISABLED', 'Sign-up is disabled on this deployment')
  }

  // invite-only: MAIN has no invite store yet (see header). Fail closed.
  rejectSignup('INVITE_REQUIRED', 'Sign-up requires an invite')
}
