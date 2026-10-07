import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { CommandContext } from '@/commands/engine'
import type { Env } from '@/env'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { getRequestPathname } from '@/shared/utils/request-url'
import { processMcpMessage, type McpJsonRpcRequest } from './mcp-server'

export const mcpController = new Elysia()
  .use(betterAuthPlugin)
  .post('/api/mcp', async (elysiaCtx) => {
    const { body, user, set } = elysiaCtx
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
    const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
    const requestPathname = getRequestPathname(elysiaCtx.request)

    const actorId = user?.id || 'mcp-agent'
    const commandContext: CommandContext = {
      db,
      kv,
      actor: {
        userId: actorId,
        source: 'ai',
      },
      tenantScope: tenantCtx?.tenant.id,
      requestMeta: {
        requestId: (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
        pathname: requestPathname,
        method: elysiaCtx.request.method,
      },
    }

    set.headers['content-type'] = 'application/json'

    if (Array.isArray(body)) {
      const results = await Promise.all(
        body.map((req) => processMcpMessage(commandContext, req as McpJsonRpcRequest))
      )
      return results
    }

    return await processMcpMessage(commandContext, body as McpJsonRpcRequest)
  }, { auth: true })
  .post('/api/admin/mcp', async (elysiaCtx) => {
    const { body, user, set } = elysiaCtx
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
    const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
    const requestPathname = getRequestPathname(elysiaCtx.request)

    const actorId = user?.id || 'mcp-agent'
    const commandContext: CommandContext = {
      db,
      kv,
      actor: {
        userId: actorId,
        source: 'ai',
      },
      tenantScope: tenantCtx?.tenant.id,
      requestMeta: {
        requestId: (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
        pathname: requestPathname,
        method: elysiaCtx.request.method,
      },
    }

    set.headers['content-type'] = 'application/json'

    if (Array.isArray(body)) {
      const results = await Promise.all(
        body.map((req) => processMcpMessage(commandContext, req as McpJsonRpcRequest))
      )
      return results
    }

    return await processMcpMessage(commandContext, body as McpJsonRpcRequest)
  }, { auth: true })
