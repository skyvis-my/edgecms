import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { AUDIT_GLOBAL_SCOPE } from './audit-chain'
import { getAuditDb } from './audit-access'
import { auditService, resolveAuditRetentionDays } from './audit.service'

const COMMAND_REFERENCE_KEYS = ['entryId', 'collectionSlug', 'collectionId', 'locale'] as const

function commandReferences(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {}
  const source = payload as Record<string, unknown>
  const refs: Record<string, unknown> = {}
  for (const key of COMMAND_REFERENCE_KEYS) {
    if (typeof source[key] === 'string') refs[key] = source[key]
  }
  for (const [listKey, countKey] of [
    ['entryIds', 'entryCount'],
    ['commands', 'commandCount'],
  ] as const) {
    if (Array.isArray(source[listKey])) refs[countKey] = source[listKey].length
  }
  return refs
}

export async function recordCommandAuditEvent(input: {
  db: Database
  env?: Env
  tenantScope?: string | null
  envelope: CommandEnvelope
  result: CommandResult
}): Promise<void> {
  const { envelope, result } = input
  if (result.status === 'dry_run') return
  await auditService.recordSafely(
    getAuditDb(input.env, input.db),
    {
      scope: input.tenantScope || AUDIT_GLOBAL_SCOPE,
      category: 'command',
      action: 'command.executed',
      outcome: result.status === 'success' ? 'success' : 'failure',
      actorId: envelope.actor.userId,
      actorSource: envelope.actor.source,
      targetType: 'command',
      targetId: result.commandId,
      metadata: {
        commandType: envelope.type,
        ...commandReferences(envelope.payload),
        ...(result.error ? { errorCode: result.error.code } : {}),
      },
    },
    { retentionDays: resolveAuditRetentionDays(input.env?.AUDIT_RETENTION_DAYS) }
  )
}

export type AuthAuditAction = 'auth.sign_in' | 'auth.sign_up' | 'auth.sign_out'

export function classifyAuthAuditAction(pathname: string, method: string): AuthAuditAction | null {
  const path = pathname.replace(/^\/api\/auth/, '').replace(/\/+$/, '')
  if (path.startsWith('/callback/')) return 'auth.sign_in'
  if (method !== 'POST') return null
  if (path === '/sign-in/social') return null
  if (path.startsWith('/sign-in/')) return 'auth.sign_in'
  if (path.startsWith('/sign-up/')) return 'auth.sign_up'
  if (path === '/sign-out') return 'auth.sign_out'
  return null
}

function authProvider(pathname: string): string | undefined {
  const match = /\/(?:sign-in|sign-up|callback)\/([^/?]+)/.exec(pathname)
  return match?.[1]
}

export function cookieHeaderFromResponse(response: Response): string | null {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  const values =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (response.headers.get('set-cookie') ?? '').split(/,(?=\s*[^;,=\s]+=)/)
  const pairs = values
    .map((value) => value.split(';')[0]?.trim() ?? '')
    .filter((pair) => pair.includes('=') && !pair.endsWith('='))
  return pairs.length > 0 ? pairs.join('; ') : null
}

function authAttemptSucceeded(response: Response, userId: string | null): boolean {
  if (response.status >= 400) return false
  const location = response.headers.get('location') ?? ''
  const redirectedWithError =
    response.status >= 300 && response.status < 400 && /[?&]error=/.test(location)
  return !redirectedWithError && Boolean(userId)
}

export async function recordAuthAuditEvent(input: {
  db: Database
  env?: Env
  action: AuthAuditAction
  pathname: string
  response: Response
  userId: string | null
}): Promise<void> {
  const succeeded = authAttemptSucceeded(input.response, input.userId)
  const provider = authProvider(input.pathname)
  await auditService.recordSafely(
    input.db,
    {
      scope: AUDIT_GLOBAL_SCOPE,
      category: 'auth',
      action: input.action,
      outcome: succeeded ? 'success' : 'failure',
      actorId: succeeded ? input.userId : null,
      actorSource: 'user',
      targetType: succeeded ? 'user' : null,
      targetId: succeeded ? input.userId : null,
      metadata: {
        ...(provider ? { provider } : {}),
        status: input.response.status,
        identityResolved: Boolean(input.userId),
      },
    },
    { retentionDays: resolveAuditRetentionDays(input.env?.AUDIT_RETENTION_DAYS) }
  )
}
