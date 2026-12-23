import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createAuthForEnv } from '@/auth/auth'
import { isMfaVerifiedSession, isSuperAdminMissingMfa, MFA_REQUIRED_MESSAGE } from '@/auth/mfa'
import { isSuperAdminEmail, isSuperAdminUser, parseSuperAdminEmails } from '@/auth/super-admin'
import { getSessionForRequest } from '@/auth/session-cache'
import type { CommandContext } from '@/commands/engine'
import { getCommandExecutionCtx } from '@/commands/commands.controller'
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
import { resolveFastPathActor } from '@/auth/access-token-guard'
import { AI_DISABLED_CODE, AI_DISABLED_MESSAGE, isTenantAiEnabled } from '@/ai/ai-access'
import {
  consumeRateLimitDistributed,
  getRateLimitKey,
  getRateLimitPolicy,
} from '@/auth/rate-limit.middleware'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { resolveFreshGlobalRole } from '@/auth/rbac'

let warnedUnboundStaticKey = false

/**
 * R8 P1#10: static MCP keys authenticate as cross-tenant admins unless the
 * operator binds them. MCP_STATIC_KEY_TENANT_ID (tenant id or slug, '*'
 * for any) scopes the key; bound keys are rejected on any other tenant —
 * and on unscoped (no-tenant) MCP paths. Unset fails closed (R10 P2-09):
 * the key is rejected until the operator binds it or sets '*'.
 */
function staticKeyAllowedForTenant(
  workerEnv: Env,
  tenant?: { id: string; slug?: string }
): boolean {
  const binding = workerEnv.MCP_STATIC_KEY_TENANT_ID?.trim()
  if (!binding) {
    // R10 P2-09: fail closed. An unbound static key previously acted as a
    // cross-tenant admin on every tenant; operators must now set
    // MCP_STATIC_KEY_TENANT_ID to a tenant id/slug or '*' explicitly.
    if (!warnedUnboundStaticKey) {
      warnedUnboundStaticKey = true
      console.warn(
        "[mcp] static API key rejected without MCP_STATIC_KEY_TENANT_ID binding. Set the binding (tenant id/slug or '*') to scope the key."
      )
    }
    return false
  }
  if (binding === '*') return true
  if (!tenant) return false
  return binding === tenant.id || binding === tenant.slug
}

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
  // R10 P2-45: persisted/JWT vocabulary is 'superadmin'; normalize it here
  // instead of demoting session super-admins to viewer over MCP.
  if (role === 'superadmin') return 'super_admin'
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

/**
 * R19 P1-01: privileged MCP claims (bearer JWT sa/role <=600s, session
 * cookie cache <=300s) are re-verified against the fresh D1 global
 * role — this route is exempt from the api-security principal and the
 * auth derive leg does not run without auth:true. A defined fresh role
 * overrides the claim; a failed/missing read strips to viewer
 * (fail-closed, GraphQL R16 P5 pattern).
 */
async function freshVerifiedMcpRole(
  db: Database,
  actorId: string,
  claimed: McpActorRole
): Promise<{ actorRole: McpActorRole; freshRaw: string | undefined }> {
  if (claimed === 'viewer') return { actorRole: claimed, freshRaw: undefined }
  const freshRaw = await resolveFreshGlobalRole(db, actorId)
  if (freshRaw === undefined) return { actorRole: 'viewer', freshRaw: undefined }
  return { actorRole: asMcpRole(freshRaw) ?? 'viewer', freshRaw }
}

async function resolveMcpAuth(
  request: Request,
  workerEnv: Env,
  db: Database,
  user?: { id: string; role?: string },
  tenantSlug?: string,
  kv?: Pick<KVNamespace, 'get'>
): Promise<{
  authenticated: boolean
  actorId?: string
  mfaRequired?: boolean
  actorKind?: 'api-key' | 'user'
  isSuperAdminActor?: boolean
  actorRole?: McpActorRole
}> {
  if (user?.id) {
    // R19 P1-01: derive-derived claim still fresh-verifies (tenant-path
    // fast-path exemption leaves editor/admin claims stale in derive).
    const verified = await freshVerifiedMcpRole(
      db,
      user.id,
      asMcpRole(user.role) ?? 'viewer'
    )
    // R21 P2-35: the derive leg never evaluated the super-admin MFA gate
    // its bearer/session siblings enforce. The derive user carries no
    // email/MFA proof, so a fresh-verified super-admin claim fails
    // closed here (leg is unreachable today — MCP routes register no
    // auth:true — but adding it must not silently drop the MFA gate).
    if (
      verified.actorRole === 'super_admin' &&
      isSuperAdminMissingMfa({ userRole: verified.freshRaw, mfaVerified: false }, workerEnv)
    ) {
      return { authenticated: false, mfaRequired: true }
    }
    return {
      authenticated: true,
      actorId: user.id,
      actorKind: 'user',
      actorRole: verified.actorRole,
    }
  }

  const headerKey = readApiKeyHeader(request)
  // R35 P3-K: a stray/invalid API-key header must not shadow a valid
  // bearer JWT below — only a MATCH short-circuits.
  if (headerKey && matchesMcpApiKey(headerKey, workerEnv)) {
    return { authenticated: true, actorId: `mcp-key-${mcpKeyFingerprint(headerKey)}`, actorKind: 'api-key', actorRole: 'admin' }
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
    // R19 P1-01: fresh-verify the claimed privileged role BEFORE the MFA
    // gate and actor build — rv/pv freshness alone kept a demoted
    // super-admin's sa=1 claim (and editor/admin claims) alive to exp.
    const claimedRole: McpActorRole =
      claims.sa === 1 ? 'super_admin' : (asMcpRole(claims.role) ?? 'viewer')
    const verified = await freshVerifiedMcpRole(db, claims.sub, claimedRole)
    const missingMfa = isSuperAdminMissingMfa(
      {
        email: claims.email,
        emailVerified: claims.ev === 1,
        userRole:
          claimedRole !== 'viewer'
            ? (verified.freshRaw ?? 'viewer')
            : claims.sa === 1
              ? 'superadmin'
              : claims.role,
        mfaVerified: claims.mfa === 1,
      },
      workerEnv
    )
    if (missingMfa) return { authenticated: false, mfaRequired: true }
    // R12 P2-3 (HTTP-path parity): the bearer must survive the same
    // revision-freshness + tenant-binding guard as REST — signature/exp
    // alone kept demoted/removed members' MCP writes alive to token exp.
    const fastPath = await resolveFastPathActor({ claims, tenantSlug, kv })
    if (fastPath.kind !== 'hit') return { authenticated: false }
    if (!tenantSlug && (claims.tid || claims.tsl)) return { authenticated: false }
    return {
      authenticated: true,
      actorId: claims.sub,
      actorKind: 'user',
      isSuperAdminActor:
        verified.actorRole === 'super_admin' ||
        isSuperAdminEmail(
          claims.email,
          parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS),
          claims.ev === 1
        ),
      actorRole: verified.actorRole,
    }
  }

  try {
    const baseURL = getRequestUrl(request).origin
    const auth = createAuthForEnv(workerEnv, baseURL)
    const session = await getSessionForRequest(auth, request)
    if (session?.user?.id) {
      // R19 P1-01: cookie-cached claims fresh-verify before the MFA gate
      // and actor build; the verified-email SA grant still stands.
      const claimedRole: McpActorRole =
        asMcpRole((session.user as { role?: unknown }).role) ??
        asMcpRole((session.session as { role?: unknown } | undefined)?.role) ??
        'viewer'
      const verified = await freshVerifiedMcpRole(db, session.user.id, claimedRole)
      const missingMfa = isSuperAdminMissingMfa(
        {
          email: session.user.email,
          emailVerified: session.user.emailVerified === true,
          userRole:
            claimedRole !== 'viewer'
              ? (verified.freshRaw ?? 'viewer')
              : (session.user as { role?: unknown }).role,
          sessionRole:
            claimedRole !== 'viewer'
              ? (verified.freshRaw ?? 'viewer')
              : (session.session as { role?: unknown } | undefined)?.role,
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
          {
            ...(session.user as { email?: string | null; emailVerified?: boolean | null }),
            role: verified.actorRole,
          },
          workerEnv
        ),
        actorRole: verified.actorRole,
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

  const auth = await resolveMcpAuth(request, workerEnv, db, user, tenantCtx?.tenant.slug, kv)

  if (auth.mfaRequired) {
    set.status = 403
    set.headers['content-type'] = 'application/json'

  // R10 P3-16: validate batch size BEFORE charging — a rejected batch
  // must not burn the caller's MCP budget (MAIN checks size first).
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
  }
    return {
      jsonrpc: '2.0',
      id: firstMessageId(body),
      error: { code: -32001, message: MFA_REQUIRED_MESSAGE },
    }
  }

  if (
    auth.authenticated &&
    auth.actorId?.startsWith('mcp-key-') &&
    !staticKeyAllowedForTenant(workerEnv, tenantCtx?.tenant)
  ) {
    set.status = 401
    set.headers['content-type'] = 'application/json'
    return {
      jsonrpc: '2.0',
      id: Array.isArray(body) ? (body[0]?.id ?? null) : ((body as { id?: unknown })?.id ?? null),
      error: {
        code: -32001,
        message: 'Unauthorized: static API key is not bound to this tenant',
      },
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

  // R32 P2 (AI-01 revised) + R34 P2-9: AI-off refuses MCP at the controller
  // BEFORE processing, except (a) handshake/list methods (initialize, ping,
  // tools/list, notifications/*) — without them no compliant client can
  // ever reach the exempt search tool; the server filters tools/list to
  // search-only when AI is off — and (b) search-only tools/call batches
  // (per-tool server gate exempts edgecms_search_rag, D1 fallback).
  const isAiOffExemptMcp = (candidate: unknown): boolean => {
    // R35 P3-BB: an empty batch is malformed (400 in batch validation),
    // not an AI-off refusal.
    if (Array.isArray(candidate) && candidate.length === 0) return true
    const messages = Array.isArray(candidate) ? candidate : [candidate]
    let sawExempt = false
    for (const message of messages) {
      if (!message || typeof message !== 'object') return false
      const record = message as Record<string, unknown>
      const method = record.method
      if (typeof method === 'string' && method.startsWith('notifications/')) {
        sawExempt = true
        continue
      }
      if (method === 'initialize' || method === 'ping' || method === 'tools/list') {
        sawExempt = true
        continue
      }
      if (method !== 'tools/call') return false
      const params = record.params as Record<string, unknown> | undefined
      if (params?.name !== 'edgecms_search_rag') return false
      sawExempt = true
    }
    return sawExempt
  }
  if (
    !isAiOffExemptMcp(body) &&
    !(await isTenantAiEnabled({ db, workerEnv, tenantId: tenantCtx?.tenant.id }))
  ) {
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
    // R21 P2-05 (MAIN parity): anchor deferred work (CDN purge,
    // revalidation, RAG) to the request instead of fire-and-forget.
    executionCtx: getCommandExecutionCtx(ctx),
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

  // R11 P2-100 (MAIN parity): validate batch shape BEFORE charging —
  // an over-limit batch must 400 without spending budget (or 429-masking).
  if (Array.isArray(body) && body.length > 25) {
    set.status = 400
    return {
      jsonrpc: '2.0',
      id: firstMessageId(body),
      error: { code: -32600, message: 'Batch request exceeds maximum of 25 messages' },
    }
  }
  if (Array.isArray(body) && body.length === 0) {
    set.status = 400
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } }
  }

  // R9 P1-08 (MAIN parity): per-message MCP cost accounting. The
  // api-security plugin charges ONE unit per HTTP request under the MCP
  // policy, so a 25-message batch cost the same as one message. Charge
  // every message against the MCP budget here, normalized to the /api/mcp
  // key so both surfaces share one budget: /api/mcp already paid 1 unit
  // in the plugin (charge N-1 more); tenant-prefixed admin mounts paid a
  // different bucket (charge N). One atomic cost=N decision per batch.
  const messageCount = Array.isArray(body) ? body.length : 1
  const isAdminMcpPath =
    requestPathname === '/api/admin/mcp' || requestPathname.endsWith('/admin/mcp')
  const unitsToCharge = isAdminMcpPath ? messageCount : Math.max(0, messageCount - 1)
  if (unitsToCharge > 0) {
    const mcpPolicy = getRateLimitPolicy('/api/mcp', request.method)
    const clientIp = request.headers.get('cf-connecting-ip') ?? undefined
    const rateLimitKey = getRateLimitKey(
      '/api/mcp',
      request.method,
      auth.actorId!,
      extractTenantSlug(requestPathname),
      clientIp
    )
    const rate = await consumeRateLimitDistributed(rateLimitKey, {
      kv,
      windowMs: mcpPolicy.windowMs,
      limit: mcpPolicy.limit,
      cost: unitsToCharge,
      source: ctx,
    })
    if (!rate.allowed) {
      set.status = 429
      return {
        jsonrpc: '2.0',
        id: firstMessageId(body),
        error: {
          code: -32000,
          message: 'Rate limited: MCP message budget exceeded for this window',
        },
      }
    }
  }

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
