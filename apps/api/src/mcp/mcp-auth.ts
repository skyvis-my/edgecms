import type { Env } from '@/env'
import { timingSafeEqual } from '@/shared/utils/timing-safe-equal'

export const TENANT_MCP_PATH = /^\/api\/tenants\/[^/]+\/api\/mcp\/?$/
/**
 * R35 P2-10: every MCP mount (tenant-prefixed, global, admin) — the plugin
 * authorization check must exempt static-key requests on all of them.
 */
export function isMcpMountPath(pathname: string): boolean {
  return (
    TENANT_MCP_PATH.test(pathname) ||
    pathname === '/api/mcp' ||
    pathname.endsWith('/api/mcp') ||
    pathname.endsWith('/admin/mcp')
  )
}


export function readApiKeyHeader(request: Request): string | undefined {
  const value = request.headers.get('x-edgecms-api-key')?.trim()
  return value ? value : undefined
}

export function readBearerToken(request: Request): string | undefined {
  const authorization = request.headers.get('authorization')?.trim()
  if (!authorization) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(authorization)
  return match?.[1]
}

export function matchesMcpApiKey(candidate: string | undefined, workerEnv: Partial<Env>): boolean {
  if (!candidate) return false
  const keys = [workerEnv.EDGECMS_API_KEY, workerEnv.MCP_API_KEY].filter(
    (key): key is string => typeof key === 'string' && key.length > 0
  )
  let matched = false
  for (const key of keys) {
    if (timingSafeEqual(candidate, key)) matched = true
  }
  return matched
}

export function hasValidMcpApiKey(request: Request, workerEnv: Partial<Env>): boolean {
  return (
    matchesMcpApiKey(readApiKeyHeader(request), workerEnv) ||
    matchesMcpApiKey(readBearerToken(request), workerEnv)
  )
}

export function looksLikeJwt(token: string | undefined): boolean {
  return !!token && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
}
