import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import type { Env } from '@/env'
import { __resetRateLimitState } from '@/auth/rate-limit.middleware'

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

vi.mock('@/auth/session-cache', () => ({
  getSessionForRequest: vi.fn(async () => null),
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

const KEY_HEADER = { 'x-edgecms-api-key': 'test-mcp-key-secret' }

function mcpRequest(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...KEY_HEADER },
    body: JSON.stringify(body),
  })
}

function ping(id: number) {
  return { jsonrpc: '2.0', id, method: 'ping' }
}

describe('MCP batch cost accounting against the MCP policy budget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetRateLimitState()
    mockProcessMcpMessage.mockResolvedValue({ jsonrpc: '2.0', id: 1, result: {} })
  })

  it('charges every batch message (beyond the plugin unit) and 429s when the budget is exhausted', async () => {
    // MCP policy budget is 20 messages/min. A 21-message batch charges 20
    // units here (the plugin charges the 1st in production).
    const batch = Array.from({ length: 21 }, (_, i) => ping(i + 1))
    const first = await mcpController.handle(mcpRequest('/api/mcp', batch))
    expect(first.status).toBe(200)
    expect(mockProcessMcpMessage).toHaveBeenCalledTimes(21)

    // Budget now exhausted: even a 2-message batch must be rejected wholesale.
    const second = await mcpController.handle(mcpRequest('/api/mcp', [ping(100), ping(101)]))
    expect(second.status).toBe(429)
    expect(mockProcessMcpMessage).toHaveBeenCalledTimes(21)
  })

  it('routes /api/admin/mcp through the MCP policy (20/min), not the admin mutation policy', async () => {
    for (let i = 0; i < 20; i++) {
      const response = await mcpController.handle(mcpRequest('/api/admin/mcp', ping(i + 1)))
      expect(response.status).toBe(200)
    }
    const overBudget = await mcpController.handle(mcpRequest('/api/admin/mcp', ping(21)))
    expect(overBudget.status).toBe(429)
    expect(mockProcessMcpMessage).toHaveBeenCalledTimes(20)
  })

  it('shares one MCP budget between /api/mcp batches and /api/admin/mcp', async () => {
    const batch = Array.from({ length: 16 }, (_, i) => ping(i + 1))
    const first = await mcpController.handle(mcpRequest('/api/mcp', batch))
    expect(first.status).toBe(200) // charges 15 units

    for (let i = 0; i < 5; i++) {
      const response = await mcpController.handle(mcpRequest('/api/admin/mcp', ping(100 + i)))
      expect(response.status).toBe(200) // charges 5 more -> 20 total
    }
    const overBudget = await mcpController.handle(mcpRequest('/api/admin/mcp', ping(200)))
    expect(overBudget.status).toBe(429)
  })

  it('rejects batches over 25 messages with 400 before charging the budget', async () => {
    const oversized = Array.from({ length: 26 }, (_, i) => ping(i + 1))
    const response = await mcpController.handle(mcpRequest('/api/mcp', oversized))
    expect(response.status).toBe(400)
    expect(mockProcessMcpMessage).not.toHaveBeenCalled()

    // Budget untouched: a full 21-message batch still fits afterwards.
    const batch = Array.from({ length: 21 }, (_, i) => ping(i + 1))
    const ok = await mcpController.handle(mcpRequest('/api/mcp', batch))
    expect(ok.status).toBe(200)
  })

  it('does not double-charge single /api/mcp messages (plugin already charges one unit)', async () => {
    for (let i = 0; i < 25; i++) {
      const response = await mcpController.handle(mcpRequest('/api/mcp', ping(i + 1)))
      expect(response.status).toBe(200)
    }
    expect(mockProcessMcpMessage).toHaveBeenCalledTimes(25)
  })
})