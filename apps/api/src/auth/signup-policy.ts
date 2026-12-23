import { APIError } from 'better-auth/api'
import type { Database } from '@/database/db'
import { invitesService } from '@/invites/invites.service'
import { usersRepository } from '@/users/users.repository'
import type { SignupPolicy } from './auth-policies'
import { isListedSuperAdminEmail } from './super-admin'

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

export function readInviteToken(ctx: HookContext): string | undefined {
  const fromBody = inviteTokenFromBody(ctx?.body)
  const raw = typeof fromBody === 'string' ? fromBody : inviteTokenFromHeaders(ctx)
  return normalizeInviteToken(raw)
}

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
    inviteToken: string | undefined
    mode: 'check' | 'consume'
  }
): Promise<void> {
  if (input.policy === 'open') return
  if (!(await usersRepository.hasAnyUser(db))) return // PE-245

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
