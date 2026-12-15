/**
 * Global-mount engine writes must work against the 'global' partition.
 *
 * On the global mount there is no tenantCtx, so the HTTP/MCP/sync/AI
 * boundaries materialize `tenantScope: undefined`. Entry handlers pass
 * that straight to repositories that throw 'Tenant scope is required'
 * on undefined, so single-tenant (global) deployments could not
 * create/update/publish through the command engine at all — while read
 * paths and assets/webhooks already default undefined to 'global'.
 * The engine must normalize an absent scope to 'global' (tenant-mounted
 * callers always carry a real tenant id and are unaffected).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { executeCommand, type CommandContext } from '../../commands/engine'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

beforeAll(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await collectionsRepository.create(db, {
    id: 'col-global',
    tenantId: 'global',
    name: 'Global posts',
    slug: 'global-posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
})

afterAll(() => {
  harness?.close()
})

describe('executeCommand on the global mount (no tenant scope)', () => {
  it('creates an entry in the global partition instead of failing fail-closed', async () => {
    const ctx: CommandContext = {
      db,
      actor: { userId: 'admin-1', source: 'admin' },
      actorRole: 'admin',
      tenantScope: undefined,
    }
    const envelope: CommandEnvelope = {
      type: 'createEntry',
      payload: { collectionId: 'col-global', slug: 'hello-global', data: { title: 'Hello' } },
      actor: { userId: 'admin-1', source: 'admin' },
      timestamp: NOW,
    } as CommandEnvelope

    const result = await executeCommand(ctx, envelope)
    expect(result.status).toBe('success')

    const { rows } = await entriesRepository.findAll(db, {
      collectionId: 'col-global',
      tenantId: 'global',
    })
    const created = rows.find((r) => r.slug === 'hello-global')
    expect(created).toBeDefined()
  })
})
