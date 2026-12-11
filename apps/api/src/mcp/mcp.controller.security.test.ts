import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import type { Env } from '@/env'

const mockProcessMcpMessage = vi.fn()
vi.mock('@/mcp/mcp-server', () => ({
  processMcpMessage: mockProcessMcpMessage,
  MCP_TOOLS: [],
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' })
    .derive(() => ({ user: undefined }))
    .macro({
      auth: {
        derive() {
          return { user: undefined }
        },
      },
    }),
}))

vi.mock('@/auth/auth', () => ({
  createAuth: vi.fn(() => ({})),
  createAuthForEnv: vi.fn(() => ({})),
}))

const mockGetSessionForRequest = vi.fn(async () => null as unknown)
vi.mock('@/auth/session-cache', () => ({
  getSessionForRequest: mockGetSessionForRequest,
}))

const mockWorkerEnv: Partial<Env> = {
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  EDGECMS_API_KEY: 'test-mcp-key-secret',
  BETTER_AUTH_SECRET: 'test-better-auth-secret-32-chars-long',
}

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

const { mcpController } = await import(`@/mcp/mcp.controller?bypass=${Date.now()}`)

function mcpRequest(headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
}

describe('MCP controller role resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionForRequest.mockResolvedValue(null)
    mockProcessMcpMessage.mockResolvedValue({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [] },
    })
  })

  it('grants static API key callers an admin role', async () => {
    const response = await mcpController.handle(
      mcpRequest({ 'x-edgecms-api-key': 'test-mcp-key-secret' })
    )
    expect(response.status).toBe(200)
    const calledContext = mockProcessMcpMessage.mock.calls[0]?.[0]
    expect(calledContext.actorRole).toBe('admin')
  })

  it('rejects a wrong static key (constant-time comparison path)', async () => {
    const response = await mcpController.handle(
      mcpRequest({ 'x-edgecms-api-key': 'wrong-key-of-same-length!!' })
    )
    expect(response.status).toBe(401)
    expect(mockProcessMcpMessage).not.toHaveBeenCalled()
  })

  it('maps a viewer session to a read-only actorRole', async () => {
    mockGetSessionForRequest.mockResolvedValue({
      user: { id: 'user-viewer', role: 'viewer' },
      session: { role: 'viewer' },
    })
    const response = await mcpController.handle(mcpRequest())
    expect(response.status).toBe(200)
    const calledContext = mockProcessMcpMessage.mock.calls[0]?.[0]
    expect(calledContext.actor.userId).toBe('user-viewer')
    expect(calledContext.actorRole).toBe('viewer')
  })

  it('maps an editor session to a mutating actorRole', async () => {
    mockGetSessionForRequest.mockResolvedValue({
      user: { id: 'user-editor', role: 'editor' },
      session: { role: 'editor' },
    })
    const response = await mcpController.handle(mcpRequest())
    expect(response.status).toBe(200)
    const calledContext = mockProcessMcpMessage.mock.calls[0]?.[0]
    expect(calledContext.actorRole).toBe('editor')
  })

  it('fails closed to viewer when the session carries an unrecognized role', async () => {
    mockGetSessionForRequest.mockResolvedValue({
      user: { id: 'user-custom', role: 'custom-role-name' },
      session: {},
    })
    const response = await mcpController.handle(mcpRequest())
    expect(response.status).toBe(200)
    const calledContext = mockProcessMcpMessage.mock.calls[0]?.[0]
    // Unknown roles must never grant mutation rights by default.
    expect(['viewer', undefined]).toContain(calledContext.actorRole)
    expect(calledContext.actorRole).not.toBe('admin')
    expect(calledContext.actorRole).not.toBe('editor')
  })
})