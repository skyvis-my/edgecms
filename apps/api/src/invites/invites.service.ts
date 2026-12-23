import type { AuthEmailSender } from '@/auth/auth-policies'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import type { ServiceResult } from '@/shared/utils/service-response'
import { rbacRepository } from '@/auth/rbac.repository'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { invitesRepository, type SignupInviteRow } from './invites.repository'

// fallow-ignore-next-line unused-export
// PE-234: SAAS parity — editor/viewer are first-class tenant roles.
export const INVITE_TENANT_ROLES = ['owner', 'admin', 'editor', 'member', 'viewer'] as const
type InviteTenantRole = (typeof INVITE_TENANT_ROLES)[number]

// fallow-ignore-next-line unused-export
export const DEFAULT_INVITE_TTL_HOURS = 72
export const MAX_INVITE_TTL_HOURS = 24 * 30

type SignupInviteView = {
  id: string
  email: string
  tenantId: string | null
  tenantRole: string | null
  createdBy: string | null
  expiresAt: string
  usedAt: string | null
  usedBy: string | null
  revoked: boolean
  createdAt: string
  status: 'pending' | 'used' | 'revoked' | 'expired'
}

type CreateInviteInput = {
  email: string
  tenantSlug?: string
  // PE-234: string so custom tenant role names pass typecheck; create()
  // validates builtin-or-existing-custom before minting.
  tenantRole?: InviteTenantRole | string
  expiresInHours?: number
  createdBy?: string
}

export function inviteSignUpPath(token: string): string {
  return `/sign-up?invite=${encodeURIComponent(token)}`
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// fallow-ignore-next-line unused-export
export async function hashInviteToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function generateInviteToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

function toView(row: SignupInviteRow, now = Date.now()): SignupInviteView {
  const status = row.revoked
    ? 'revoked'
    : row.usedAt !== null
      ? 'used'
      : row.expiresAt <= now
        ? 'expired'
        : 'pending'
  return {
    id: row.id,
    email: row.email,
    tenantId: row.tenantId,
    tenantRole: row.tenantRole,
    createdBy: row.createdBy,
    expiresAt: new Date(row.expiresAt).toISOString(),
    usedAt: row.usedAt === null ? null : new Date(row.usedAt).toISOString(),
    usedBy: row.usedBy,
    revoked: row.revoked,
    createdAt: new Date(row.createdAt).toISOString(),
    status,
  }
}

// A consume older than this with no completing user is abandoned and
// recoverable by a same-token+email retry; fresher consumes stay
// single-winner under concurrency.
const INVITE_STALE_CONSUME_MS = 5 * 60 * 1000

export const invitesService = {
  async create(
    db: Database,
    input: CreateInviteInput
  ): Promise<ServiceResult<{ invite: SignupInviteView; token: string }>> {
    const email = normalizeEmail(input.email)
    if (!email.includes('@')) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: 'A valid email is required' } }
    }
    const hours = input.expiresInHours ?? DEFAULT_INVITE_TTL_HOURS
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_INVITE_TTL_HOURS) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `expiresInHours must be between 1 and ${MAX_INVITE_TTL_HOURS}`,
        },
      }
    }
    if (input.tenantRole && !input.tenantSlug) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'tenantRole requires tenantSlug' },
      }
    }

    let tenantId: string | null = null
    if (input.tenantSlug) {
      const tenant =
        (await tenantsRepository.findBySlug(db, input.tenantSlug)) ??
        (await tenantsRepository.findById(db, input.tenantSlug))
      if (!tenant) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Tenant '${input.tenantSlug}' not found` },
        }
      }
      tenantId = tenant.id
    }

    if (input.tenantRole && tenantId) {
      const builtin = (INVITE_TENANT_ROLES as readonly string[]).includes(input.tenantRole)
      const custom = builtin
        ? undefined
        : await rbacRepository
            .findRoleByTenantAndName(db, tenantId, input.tenantRole)
            .catch(() => undefined)
      if (!builtin && !custom) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `tenantRole must be one of: ${INVITE_TENANT_ROLES.join(', ')}, or an existing custom role name for this tenant`,
          },
        }
      }
    }

    const token = generateInviteToken()
    const now = Date.now()
    const row = await invitesRepository.create(db, {
      id: crypto.randomUUID(),
      tokenHash: await hashInviteToken(token),
      email,
      tenantId,
      tenantRole: tenantId ? (input.tenantRole ?? 'member') : null,
      createdBy: input.createdBy ?? null,
      expiresAt: now + Math.round(hours * 60 * 60 * 1000),
      createdAt: now,
    })
    return { success: true, data: { invite: toView(row, now), token } }
  },

  async sendInviteEmail(input: {
    sender: AuthEmailSender | undefined
    invite: SignupInviteView
    token: string
    origin: string
  }): Promise<boolean> {
    if (!input.sender) return false
    const url = `${input.origin}${inviteSignUpPath(input.token)}`
    try {
      await input.sender.send({
        to: input.invite.email,
        subject: 'You have been invited to EdgeCMS',
        text: `You have been invited to create an EdgeCMS account.\n\nOpen this link to sign up:\n\n${url}\n\nThe invite works once and expires at ${input.invite.expiresAt}.`,
      })
      return true
    } catch (err) {
      logger.warn('invite_email_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  async list(db: Database): Promise<ServiceResult<SignupInviteView[]>> {
    const now = Date.now()
    const rows = await invitesRepository.list(db)
    return { success: true, data: rows.map((row) => toView(row, now)) }
  },

  // R42 PE-147 (SAAS parity): tenant workspace owners/admins list their
  // tenant's invites (route-guarded in tenants.controller).
  async listForTenant(db: Database, tenantId: string): Promise<ServiceResult<SignupInviteView[]>> {
    const rows = await invitesRepository.listForTenant(db, tenantId)
    const now = Date.now()
    return { success: true, data: rows.map((r) => toView(r, now)) }
  },

  async revoke(db: Database, id: string, tenantId?: string): Promise<ServiceResult<{ id: string }>> {
    const existing = await invitesRepository.findById(db, id)
    // R42 PE-147 (SAAS parity): cross-tenant revoke reads as not-found.
    if (!existing || (tenantId !== undefined && existing.tenantId !== tenantId)) {
      return { success: false, error: { code: 'NOT_FOUND', message: `Invite '${id}' not found` } }
    }
    if (!(await invitesRepository.revoke(db, id, Date.now()))) {
      return {
        success: false,
        error: { code: 'CONFLICT', message: 'Invite was already used or revoked' },
      }
    }
    return { success: true, data: { id } }
  },

  async isUsable(db: Database, input: { token: string; email: string }): Promise<boolean> {
    const row = await invitesRepository.findByTokenHash(db, await hashInviteToken(input.token))
    return Boolean(
      row &&
        !row.revoked &&
        row.usedAt === null &&
        row.expiresAt > Date.now() &&
        row.email === normalizeEmail(input.email)
    )
  },

  async consume(
    db: Database,
    input: { token: string; email: string }
  ): Promise<SignupInviteRow | undefined> {
    const tokenHash = await hashInviteToken(input.token)
    const email = normalizeEmail(input.email)
    const now = Date.now()
    const consumed = await invitesRepository.consume(db, { tokenHash, email, now })
    if (consumed) return consumed
    // R38 P2: a prior attempt that consumed but never completed (user
    // creation failed downstream of the consume) must not burn the invite
    // forever. Recovery requires the same token+email, unrevoked,
    // unexpired, and no completing user recorded — completion itself
    // stays single-use via the usedBy CAS in complete().
    const row = await invitesRepository.findByTokenHash(db, tokenHash)
    if (!row || row.usedAt === null || row.usedBy !== null || row.revoked) return undefined
    if (row.email !== email || row.expiresAt <= now) return undefined
    // PE-243: if NO user exists for this email and the consume is older
    // than a short grace window, the prior attempt failed before/at
    // insert — reconsume instead of forcing the full 5-minute dead
    // window. The grace keeps genuinely concurrent signups (insert not
    // yet landed) single-winner via the stale-window path below.
    const existingUserId = await tenantsRepository
      .findUserIdByIdOrEmail(db, email)
      .catch(() => null)
    if (!existingUserId && now - row.usedAt > 2_000) {
      return invitesRepository.reconsume(db, row.id, row.usedAt, now)
    }
    // Staleness window: a consume from an in-flight concurrent signup is
    // seconds old and must stay single-winner; only an abandoned consume
    // (no completion within the window) is recoverable.
    if (now - row.usedAt <= INVITE_STALE_CONSUME_MS) return undefined
    return invitesRepository.reconsume(db, row.id, row.usedAt, now)
  },

  async complete(db: Database, input: { token: string; userId: string }): Promise<void> {
    const row = await invitesRepository.findByTokenHash(db, await hashInviteToken(input.token))
    if (!row || row.usedAt === null || row.revoked) return
    if (row.usedBy !== null && row.usedBy !== input.userId) return
    // R38 P2: grant membership BEFORE stamping usedBy, and stay re-runnable
    // for the same user. Previously a membership failure left usedBy set
    // with no membership and no retry path (usedBy non-null early-return).
    if (row.tenantId && row.tenantRole) {
      const existing = await tenantsRepository.findTenantUser(db, row.tenantId, input.userId)
      if (!existing) {
        await tenantsRepository.addUserToTenant(db, {
          tenantId: row.tenantId,
          userId: input.userId,
          role: row.tenantRole,
          createdAt: new Date().toISOString(),
        })
      }
    }
    if (row.usedBy === null) await invitesRepository.setUsedBy(db, row.id, input.userId)
  },
}
