/**
 * Regression tests: sync push must thread env + tenant scope.
 *
 * - ctx.env reaches the command engine so CDN revalidation and the webhook
 *   outbox relay run for synced commands.
 * - Conflict serverState lookups are tenant-scoped (no cross-tenant reads).
 */

import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { executeSyncPushCommands } from './sync.service'

const db = {} as Database
const kv = {} as KVNamespace
const env = { FRONTEND_REVALIDATE_URL: 'https://cdn.example.com' } as unknown as Env

describe('executeSyncPushCommands context threading', () => {
  it('passes env and tenantScope into the command context', async () => {
    const executeCommandFn = vi.fn().mockResolvedValue({
      commandId: 'c1',
      type: 'updateEntry',
      status: 'success',
      data: { id: 'e1' },
      executedAt: new Date().toISOString(),
    })

    await executeSyncPushCommands({
      commands: [{ type: 'updateEntry', payload: { entryId: 'e1' } }],
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-acme',
      env,
      tenantScope: 'tenant-acme',
      executeCommandFn,
    })

    expect(executeCommandFn).toHaveBeenCalledWith(
      expect.objectContaining({
        env,
        tenantScope: 'tenant-acme',
        syncChannel: 'tenant-acme',
      }),
      expect.anything()
    )
  })

  it('derives tenant scope from the sync channel when not explicit', async () => {
    const executeCommandFn = vi.fn().mockResolvedValue({
      commandId: 'c1',
      type: 'updateEntry',
      status: 'success',
      executedAt: new Date().toISOString(),
    })

    await executeSyncPushCommands({
      commands: [{ type: 'updateEntry', payload: {} }],
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-2',
      executeCommandFn,
    })

    expect(executeCommandFn).toHaveBeenCalledWith(
      expect.objectContaining({ tenantScope: 'tenant-2' }),
      expect.anything()
    )
  })

  it('scopes conflict serverState reads to the tenant', async () => {
    const executeCommandFn = vi.fn().mockResolvedValue({
      commandId: 'c1',
      type: 'updateEntry',
      status: 'failed',
      error: { code: 'VERSION_CONFLICT', message: 'version mismatch' },
      executedAt: new Date().toISOString(),
    })
    const findEntryByIdFn = vi.fn().mockResolvedValue({ id: 'e1', version: 9 })

    const results = await executeSyncPushCommands({
      commands: [{ type: 'updateEntry', payload: { entryId: 'e1', data: { title: 'x' } } }],
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-acme',
      env,
      executeCommandFn,
      findEntryByIdFn,
    })

    expect(results[0]?.status).toBe('conflict')
    expect(findEntryByIdFn).toHaveBeenCalledWith(db, 'e1', 'tenant-acme')
  })

  it('global channel conflict reads use the global partition scope, not another tenant', async () => {
    const executeCommandFn = vi.fn().mockResolvedValue({
      commandId: 'c1',
      type: 'updateEntry',
      status: 'failed',
      error: { code: 'VERSION_CONFLICT', message: 'version mismatch' },
      executedAt: new Date().toISOString(),
    })
    const findEntryByIdFn = vi.fn().mockResolvedValue({ id: 'e1', version: 9 })

    await executeSyncPushCommands({
      commands: [{ type: 'updateEntry', payload: { entryId: 'e1' } }],
      userId: 'u1',
      db,
      kv,
      syncChannel: 'global',
      executeCommandFn,
      findEntryByIdFn,
    })

    expect(findEntryByIdFn).toHaveBeenCalledWith(db, 'e1', 'global')
  })
})