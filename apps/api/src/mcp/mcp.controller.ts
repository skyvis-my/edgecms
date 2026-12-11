import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createAuthForEnv } from '@/auth/auth'
import { isMfaVerifiedSession, isSuperAdminMissingMfa, MFA_REQUIRED_MESSAGE } from '@/auth/mfa'
import { isSuperAdminUser } from '@/auth/super-admin'
import { getSessionForRequest } from '@/auth/session-cache'
import type { CommandContext } from '@/commands/engine'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { resolveRequestMembershipRole, type TenantContext } from '@/tenants/tenant-context'
import { createCommandHostHooks } from '@/host/command-hooks'
import { getHostRuntime } from '@/host/host-context'
import { getRequestPathname, getRequestUrl } from '@/shared/utils/request-url'
import { processMcpMessage, type McpJsonRpcResponse } from './mcp-server'
import { looksLikeJwt, matchesMcpApiKey, readApiKeyHeader, readBearerToken } from './mcp-auth'
import { parseAccessClaims, validateRequestJwt } from '@/auth/jwt'
import { AI_DISABLED_CODE, AI_DISABLED_MESSAGE, isTenantAiEnabled } from '@/ai/ai-access'

// fallow-ignore-next-line complexity
/** Roles allowed to run MCP mutation tools (preview/execute). */
export type McpActorRole = 'viewer' | 'editor' | 'admin' | 'owner' | 'super_admin'

function asMcpRole(role: unknown): McpActorRole | undefined {
  if (
    role === 'viewer' ||
    role === 'editor' ||
    role === 'admin' ||
    role === 'owner' ||
    role === 'super_admin'
  ) {
    return role
  }
  return undefined
}

/**
 * Non-cryptographic fingerprint of a machine API key, used only as a stable,
 * non-sensitive actor label. The key prefix itself must never be persisted
 * (actor ids land in command envelopes and audit rows), and two keys sharing
 * a prefix must not collide as one principal.
 */
function mcpKeyFingerprint(key: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`
}

async function resolveMcpAuth(
  request: Request,
  workerEnv: Env,
  user?: { id: string; role?: string }
): Promise<{
  authenticated: boolean
  actorId?: string
  mfaRequired?: boolean
  actorKind?: 'api-key' | 'user'
  isSuperAdminActor?: boolean
  actorRole?: McpActorRole
}> {
  if (user?.id) {
    return {
      authenticated: true,
      actorId: user.id,
      actorKind: 'user',
      actorRole: asMcpRole(user.role) ?? 'viewer',
    }
  }

  const headerKey = readApiKeyHeader(request)
  if (headerKey) {
    return matchesMcpApiKey(headerKey, workerEnv)
      ? { authenticated: true, actorId: `mcp-key-${mcpKeyFingerprint(headerKey)}`, actorKind: 'api-key', actorRole: 'admin' }
      : { authenticated: false }
  }

  const bearer = readBearerToken(request)
  if (bearer) {
    if (matchesMcpApiKey(bearer, workerEnv)) {
      return { authenticated: true, actorId: `mcp-key-${mcpKeyFingerprint(bearer)}`, actorKind: 'api-key', actorRole: 'admin' }
    }
    if (!looksLikeJwt(bearer)) return { authenticated: false }
    const validation = await validateRequestJwt(request, {
      secret: workerEnv.JWT_HS256_SECRET,
      issuer: workerEnv.JWT_ISSUER,
      audience: workerEnv.JWT_AUDIENCE,
      required: true,
    })
    const claims = validation.valid ? parseAccessClaims(validation.payload) : undefined
    if (!claims) return { authenticated: false }
    const missingMfa = isSuperAdminMissingMfa(
      {
        email: claims.email,
        emailVerified: claims.ev === 1,
        userRole: claims.sa === 1 ? 'superadmin' : claims.role,
        mfaVerified: claims.mfa === 1,
      },
      workerEnv
    )
    if (missingMfa) return { authenticated: false, mfaRequired: true }
    return {
      authenticated: true,
      actorId: claims.sub,
      actorKind: 'user',
      isSuperAdminActor: claims.sa === 1,
      actorRole: claims.sa === 1 ? 'super_admin' : (asMcpRole(claims.role) ?? 'viewer'),
    }
  }

  try {
    const baseURL = getRequestUrl(request).origin
    const auth = createAuthForEnv(workerEnv, baseURL)
    const session = await getSessionForRequest(auth, request)
    if (session?.user?.id) {
      const missingMfa = isSuperAdminMissingMfa(
        {
          email: session.user.email,
          emailVerified: session.user.emailVerified === true,
          userRole: (session.user as { role?: unknown }).role,
          sessionRole: (session.session as { role?: unknown } | undefined)?.role,
          mfaVerified: isMfaVerifiedSession(session),
        },
        workerEnv
      )
      if (missingMfa) return { authenticated: false, mfaRequired: true }
      return {
        authenticated: true,
        actorId: session.user.id,
        actorKind: 'user',
        isSuperAdminActor: isSuperAdminUser(
          session.user as { email?: string | null; emailVerified?: boolean | null; role?: unknown },
          workerEnv
        ),
        actorRole:
          asMcpRole((session.user as { role?: unknown }).role) ??
          asMcpRole((session.session as { role?: unknown } | undefined)?.role) ??
          'viewer',
      }
    }
  } catch {
  }

  return { authenticated: false }
}

function firstMessageId(body: unknown): string | number | null {
  const first = Array.isArray(body) ? body[0] : body
  if (first && typeof first === 'object' && 'id' in first) {
    const id = (first as { id?: unknown }).id
    if (typeof id === 'string' || typeof id === 'number') return id
  }
  return null
}

interface McpRequestContext {
  body: unknown
  request: Request
  headers: Record<string, string | undefined>
  set: { status?: unknown; headers: Record<string, string> }
  user?: { id: string }
  db: Database
  kv: KVNamespace
  workerEnv: Env
  tenantCtx?: TenantContext
  requestId?: string
}

// fallow-ignore-next-line complexity
async function handleMcpRequest(ctx: McpRequestContext) {
  const { body, set, user, workerEnv, db, kv, tenantCtx, request } = ctx
  const requestPathname = getRequestPathname(request)

  const auth = await resolveMcpAuth(request, workerEnv, user)

  if (auth.mfaRequired) {
    set.status = 403
    set.headers['content-type'] = 'application/json'
    return {
      jsonrpc: '2.0',
      id: firstMessageId(body),
      error: { code: -32001, message: MFA_REQUIRED_MESSAGE },
    }
  }

  if (!auth.authenticated || !auth.actorId) {
    set.status = 401
    set.headers['content-type'] = 'application/json'
    return {
      jsonrpc: '2.0',
      id: firstMessageId(body),
      error: {
        code: -32001,
        message: 'Unauthorized: MCP endpoint requires an active session or a valid X-EdgeCMS-API-Key header',
      },
    }
  }

  if (!(await isTenantAiEnabled({ db, workerEnv, tenantId: tenantCtx?.tenant.id }))) {
    set.status = 403
    set.headers['content-type'] = 'application/json'
    return {
      jsonrpc: '2.0',
      id: firstMessageId(body),
      error: { code: -32003, message: AI_DISABLED_MESSAGE, data: { code: AI_DISABLED_CODE } },
    }
  }

  // W4-02: session/fast actors may be tenant owner/editor personas whose
  // global role is 'viewer'; thread the scope-bound membership role so the
  // engine agrees with the HTTP boundary. Static API keys (mcp-key-*) are
  // operator machine secrets with their own actorRole and no membership
  // row to resolve.
  const actorTenantRole =
    tenantCtx && auth.actorId && !auth.actorId.startsWith('mcp-key-')
      ? await resolveRequestMembershipRole(db, request, auth.actorId, tenantCtx)
      : undefined

  const commandContext: CommandContext = {
    db,
    kv,
    env: workerEnv,
    actor: {
      userId: auth.actorId,
      source: 'ai',
    },
    tenantScope: tenantCtx?.tenant.id,
    actorTenantId: tenantCtx?.tenant.id,
    actorTenantRole,
    actorKind: auth.actorKind,
    isSuperAdminActor: auth.isSuperAdminActor,
    actorRole: auth.actorRole ?? 'viewer',
    actorSuperAdminByEmail: auth.isSuperAdminActor === true,
    hostHooks: createCommandHostHooks(getHostRuntime(request), {
      source: ctx,
      tenant: tenantCtx?.tenant,
      actorId: auth.actorId,
    }),
    requestMeta: {
      requestId: ctx.requestId ?? crypto.randomUUID(),
      pathname: requestPathname,
      method: request.method,
    },
  }

  set.headers['content-type'] = 'application/json'

  if (Array.isArray(body)) {
    if (body.length === 0) {
      set.status = 400
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } }
    }
    if (body.length > 25) {
      set.status = 400
      return {
        jsonrpc: '2.0',
        id: firstMessageId(body),
        error: {
          code: -32600,
          message: 'Batch request exceeds maximum of 25 messages',
        },
      }
    }
    const results: McpJsonRpcResponse[] = []
    for (let i = 0; i < body.length; i += 5) {
      const chunk = body.slice(i, i + 5)
      const settled = await Promise.all(chunk.map((msg) => processMcpMessage(commandContext, msg)))
      for (const response of settled) if (response) results.push(response)
    }
    if (results.length === 0) return accepted(set)
    return results
  }

  const response = await processMcpMessage(commandContext, body)
  if (!response) return accepted(set)
  return response
}

function accepted(set: McpRequestContext['set']) {
  set.status = 202
  delete set.headers['content-type']
  return new Response(null, { status: 202 })
}

function methodNotAllowed(set: McpRequestContext['set']) {
  set.status = 405
  set.headers['allow'] = 'POST'
  set.headers['content-type'] = 'application/json'
  return {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'Method not allowed: use POST for MCP JSON-RPC messages' },
  }
}

export const mcpController = new Elysia()
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .post('/api/mcp', (ctx) => handleMcpRequest(ctx as unknown as McpRequestContext))
  .post('/api/admin/mcp', (ctx) => handleMcpRequest(ctx as unknown as McpRequestContext))
  .get('/api/mcp', ({ set }) => methodNotAllowed(set as McpRequestContext['set']))
  .delete('/api/mcp', ({ set }) => methodNotAllowed(set as McpRequestContext['set']))
  .get('/api/admin/mcp', ({ set }) => methodNotAllowed(set as McpRequestContext['set']))
  .delete('/api/admin/mcp', ({ set }) => methodNotAllowed(set as McpRequestContext['set']))
