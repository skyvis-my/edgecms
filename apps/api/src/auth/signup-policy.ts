import { APIError } from 'better-auth/api'
import type { Database } from '@/database/db'
import { invitesService } from '@/invites/invites.service'
import { usersRepository } from '@/users/users.repository'
import type { SignupPolicy } from './auth-policies'
import { isListedSuperAdminEmail } from './super-admin'

/** Header alternative to the `inviteToken` sign-up body field. */
// Header name is part of the sign-up invite contract; retained for callers and tests.
// fallow-ignore-next-line unused-export
export const INVITE_TOKEN_HEADER = 'x-edgecms-invite-token'

const MAX_INVITE_TOKEN_LENGTH = 256

type HookContext =
  | {
      body?: unknown
      headers?: Headers
      request?: Request
    }
  | null
  | undefined

function inviteTokenFromBody(body: unknown): unknown {
  return body && typeof body === 'object' ? (body as { inviteToken?: unknown }).inviteToken : undefined
}

function inviteTokenFromHeaders(ctx: HookContext): string | undefined {
  return (
    ctx?.headers?.get(INVITE_TOKEN_HEADER) ?? ctx?.request?.headers.get(INVITE_TOKEN_HEADER) ?? undefined
  )
}

function normalizeInviteToken(raw: string | undefined): string | undefined {
  const token = raw?.trim()
  if (!token || token.length > MAX_INVITE_TOKEN_LENGTH) return undefined
  return token
}

/** Reads an invite token from the sign-up body (`inviteToken`) or header. */
export function readInviteToken(ctx: HookContext): string | undefined {
  const fromBody = inviteTokenFromBody(ctx?.body)
  const raw = typeof fromBody === 'string' ? fromBody : inviteTokenFromHeaders(ctx)
  return normalizeInviteToken(raw)
}

function rejectSignup(code: string, message: string): never {
  throw new APIError('FORBIDDEN', { code, message })
}

/**
 * An address in SUPER_ADMIN_EMAILS can be registered only when its ownership
 * is proven: an email sender is configured (so the account must verify
 * before it can sign in) or the identity provider already verified it.
 * Without this, anyone could claim a listed address before its owner does.
 */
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

/**
 * Enforces the signup policy for one new account (PRD HS-01).
 *
 * `check` validates without side effects (early, clear error on the sign-up
 * endpoint). `consume` is authoritative: it runs right before the user row is
 * written, for every account creation path (email and social), and atomically
 * uses up the invite so it cannot be replayed.
 *
 * The first account of an empty deployment is always allowed so operators can
 * bootstrap a fresh install under `disabled` or `invite-only`.
 */
export async function enforceSignupPolicy(
  db: Database,
  input: {
    policy: SignupPolicy
    email: string
    inviteToken: string | undefined
    mode: 'check' | 'consume'
  }
): Promise<void> {
  if (input.policy === 'open') return
  if ((await usersRepository.countAll(db)) === 0) return

  if (input.policy === 'disabled') {
    rejectSignup('SIGNUP_DISABLED', 'Sign-up is disabled on this deployment')
  }

  if (!input.inviteToken) {
    rejectSignup('INVITE_REQUIRED', 'Sign-up requires an invite')
  }

  const ok =
    input.mode === 'check'
      ? await invitesService.isUsable(db, { token: input.inviteToken, email: input.email })
      : Boolean(await invitesService.consume(db, { token: input.inviteToken, email: input.email }))
  if (!ok) {
    rejectSignup('INVITE_INVALID', 'Invite is invalid, expired, already used or for another email')
  }
}
