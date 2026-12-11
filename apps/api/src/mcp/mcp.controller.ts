import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createAuthForEnv } from '@/auth/auth'
import { getSessionForRequest } from '@/auth/session-cache'
import type { CommandContext } from '@/commands/engine'
import { getCommandExecutionCtx } from '@/commands/commands.controller'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { resolveRequestMembershipRole, type TenantContext } from '@/tenants/tenant-context'
import { getRequestPathname, getRequestUrl } from '@/shared/utils/request-url'
import { resolveActorSessionDetails } from '@/auth/rbac'
import {
  consumeRateLimitDistributed,
  getRateLimitKey,
  getRateLimitPolicy,
} from '@/auth/rate-limit.middleware'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { processMcpMessage, type McpJsonRpcRequest } from './mcp-server'

const mcpKeyEncoder = new TextEncoder()

/**
 * Constant-time string comparison for static API keys (mirrors the
 * auth/csrf.middleware pattern) so key validation does not leak the
 * expected secret through timing side channels.
 */
function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = mcpKeyEncoder.encode(a)
  const bBytes = mcpKeyEncoder.encode(b)
  if (aBytes.byteLength !== bBytes.byteLength) return false
  let mismatch = 0
  for (let i = 0; i < aBytes.byteLength; i++) {
    mismatch |= aBytes[i]! ^ bBytes[i]!
  }
  return mismatch === 0
}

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
  headers: Record<string, string | undefined>,
  workerEnv: Env,
  user?: { id: string; role?: string }
): Promise<{ authenticated: boolean; actorId?: string; actorRole?: McpActorRole }> {
  // 1. Session auth from betterAuthPlugin. Unknown roles fail closed to
  // 'viewer' (read-only tools) — never grant mutation rights by default.
  if (user?.id) {
    return { authenticated: true, actorId: user.id, actorRole: asMcpRole(user.role) ?? 'viewer' }
  }

  // 2. Check X-EdgeCMS-API-Key or Bearer token header
  const apiKey =
    request.headers.get('x-edgecms-api-key') ||
    headers['x-edgecms-api-key'] ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')

  if (apiKey && typeof apiKey === 'string' && apiKey.trim().length > 0) {
    const cleanKey = apiKey.trim()
    const valid =
      (typeof workerEnv.EDGECMS_API_KEY === 'string' &&
        workerEnv.EDGECMS_API_KEY.length > 0 &&
        timingSafeEqual(cleanKey, workerEnv.EDGECMS_API_KEY)) ||
      (typeof workerEnv.MCP_API_KEY === 'string' &&
        workerEnv.MCP_API_KEY.length > 0 &&
        timingSafeEqual(cleanKey, workerEnv.MCP_API_KEY))

    if (valid) {
      // Static keys are operator-provisioned machine secrets: full mutation
      // rights, but still scoped to the resolved tenant by the command ctx.
      return {
        authenticated: true,
        actorId: `mcp-key-${mcpKeyFingerprint(cleanKey)}`,
        actorRole: 'admin',
      }
    }
    return { authenticated: false }
  }

  // 3. Fallback check for session cookie if not pre-populated
  try {
    const baseURL = getRequestUrl(request).origin
    const auth = createAuthForEnv(workerEnv, baseURL)
    const session = await getSessionForRequest(auth, request)
    if (session?.user?.id) {
      // Prefer the role carried on the session/user; fall back to the shared
      // RBAC resolver (persisted role + first-user bootstrap), then viewer.
      let role =
        asMcpRole((session.user as { role?: unknown }).role) ??
        asMcpRole((session.session as { role?: unknown } | undefined)?.role)
      if (!role) {
        try {
          const details = await resolveActorSessionDetails(request)
          role = asMcpRole(details.actorRole)
        } catch {
          // Role resolution failed: fail closed to read-only.
        }
      }
      return { authenticated: true, actorId: session.user.id, actorRole: role ?? 'viewer' }
    }
  } catch {
    // Session resolution failed
  }

  return { authenticated: false }
}

interface McpRequestContext {
  body: unknown
  request: Request
  headers: Record<string, string | undefined>
  set: { status?: unknown; headers: Record<string, string> }
  user?: { id: string; role?: string }
  db: Database
  kv: KVNamespace
  workerEnv: Env
  tenantCtx?: TenantContext
  requestId?: string
}

async function handleMcpRequest(ctx: McpRequestContext) {
  const { body, set, user, workerEnv, db, kv, tenantCtx, request } = ctx
  const requestPathname = getRequestPathname(request)

  const auth = await resolveMcpAuth(
    request,
    ctx.headers,
    workerEnv,
    user
  )

  if (!auth.authenticated || !auth.actorId) {
    set.status = 401
    set.headers['content-type'] = 'application/json'
    return {
      jsonrpc: '2.0',
      id: Array.isArray(body) ? (body[0]?.id ?? null) : ((body as McpJsonRpcRequest)?.id ?? null),
      error: {
        code: -32001,
        message: 'Unauthorized: MCP endpoint requires an active session or a valid X-EdgeCMS-API-Key header',
      },
    }
  }

  // W4-02: session/fast actors may be tenant owner/editor personas whose
  // global role is 'viewer'; thread the scope-bound membership role so the
  // engine and the MCP mutation gate agree with the HTTP boundary. Static
  // API keys (mcp-key-*) are operator machine secrets with their own
  // actorRole and no membership row to resolve.
  const actorTenantRole =
    tenantCtx && auth.actorId && !auth.actorId.startsWith('mcp-key-')
      ? await resolveRequestMembershipRole(db, request, auth.actorId, tenantCtx)
      : undefined

  const commandContext: CommandContext = {
    db,
    kv,
    env: workerEnv,
    // Ticket 42: anchor deferred work (RAG index/teardown) to the request.
    executionCtx: getCommandExecutionCtx(ctx),
    actor: {
      userId: auth.actorId,
      source: 'ai',
    },
    actorRole: auth.actorRole ?? 'viewer',
    tenantScope: tenantCtx?.tenant.id,
    actorTenantId: tenantCtx?.tenant.id,
    actorTenantRole,
    requestMeta: {
      requestId: ctx.requestId ?? crypto.randomUUID(),
      pathname: requestPathname,
      method: request.method,
    },
  }

  set.headers['content-type'] = 'application/json'

  const firstMessageId = Array.isArray(body)
    ? ((body[0] as McpJsonRpcRequest)?.id ?? null)
    : ((body as McpJsonRpcRequest)?.id ?? null)

  if (Array.isArray(body) && body.length > 25) {
    set.status = 400
    return {
      jsonrpc: '2.0',
      id: firstMessageId,
      error: {
        code: -32600,
        message: 'Batch request exceeds maximum of 25 messages',
      },
    }
  }

  // Per-message MCP cost accounting. The api-security plugin charges ONE
  // rate-limit unit per HTTP request, and its policy branch only matches
  // /api/mcp — /api/admin/mcp falls through to the admin-mutation policy.
  // Charge every message here against the MCP policy budget (normalized to
  // the /api/mcp key so both surfaces share one budget):
  // - /api/mcp: the plugin already charged 1 unit under MCP_POLICY, so
  //   charge messageCount - 1 additional units.
  // - /api/admin/mcp (any tenant-prefixed admin mount): the plugin charged
  //   a different (admin) bucket, so charge the full messageCount here.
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
      auth.actorId,
      extractTenantSlug(requestPathname),
      clientIp
    )
    // Charge the whole batch in ONE atomic multi-unit decision: the batch
    // costs N tokens (one per message), not 1 token per batch — but it is
    // consumed as a single `cost=N` charge instead of N sequential calls.
    // That keeps a 25-message batch at one KV read and at most one coalesced
    // CAS write on the key (previously up to 24 read-modify-writes amplified
    // the same key and raced each other), and a charge that would exceed the
    // window budget is rejected wholesale without consuming.
    const rate = await consumeRateLimitDistributed(rateLimitKey, {
      kv,
      windowMs: mcpPolicy.windowMs,
      limit: mcpPolicy.limit,
      cost: unitsToCharge,
      failureMode: mcpPolicy.failureMode,
      source: ctx,
      l1TtlMs: mcpPolicy.windowMs,
    })
    if (!rate.allowed) {
      set.status = 429
      return {
        jsonrpc: '2.0',
        id: firstMessageId,
        error: {
          code: -32000,
          message: 'Rate limited: MCP message budget exceeded for this window',
        },
      }
    }
  }

  if (Array.isArray(body)) {
    const results: unknown[] = []
    for (let i = 0; i < body.length; i += 5) {
      const chunk = body.slice(i, i + 5)
      const settled = await Promise.all(
        chunk.map((req) => processMcpMessage(commandContext, req as McpJsonRpcRequest))
      )
      results.push(...settled)
    }
    return results
  }

  return processMcpMessage(commandContext, body as McpJsonRpcRequest)
}

export const mcpController = new Elysia()
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .post('/api/mcp', (ctx) => handleMcpRequest(ctx as unknown as McpRequestContext))
  .post('/api/admin/mcp', (ctx) => handleMcpRequest(ctx as unknown as McpRequestContext))
