/**
 * ROUND 5 WAVE E / LANE e4 — per-envelope key derivation on the push path.
 *
 * The engine dedups on `envelope.idempotencyKey || ctx.idempotencyKey`
 * (engine.ts:1002); with neither it mints a random commandId (:1004) and skips
 * the reserve/guard block. So the whole replay guarantee rests on what
 * sync.service puts into the envelope:
 *
 * - a batch-level `Idempotency-Key` header must fan out to one DISTINCT key per
 *   command (`<key>:<index>`), never the same key for all 100 — 100 commands
 *   sharing a key would collapse into one applied command and 99
 *   IDEMPOTENCY_CONFLICTs.
 * - a client-supplied per-command key must survive the batch renumbering (it
 *   wins over the header-derived one).
 * - a blank header must not mint a junk key.
 * - no key at all must stay exactly as before: `idempotencyKey` absent.
 */
import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import {
  executeSyncPushCommands,
  resolveSyncPushIdempotencyKey,
} from '../../sync/sync.service'

const db = {} as Database
const kv = {} as KVNamespace

function successResult(executedAt: string) {
  return {
    commandId: 'c1',
    type: 'createEntry' as const,
    status: 'success' as const,
    data: { id: 'e1' },
    executedAt,
  }
}

async function capturedEnvelopes(params: {
  commands: { type: string; payload: Record<string, unknown>; idempotencyKey?: string }[]
  batchIdempotencyKey?: string
}) {
  const seen: CommandEnvelope[] = []
  const executeCommandFn = vi.fn(async (_ctx, envelope: CommandEnvelope) => {
    seen.push(envelope)
    return successResult(new Date(Date.now() + seen.length).toISOString())
  })

  await executeSyncPushCommands({
    commands: params.commands,
    userId: 'u1',
    db,
    kv,
    syncChannel: 'tenant-1',
    tenantScope: 'tenant-1',
    batchIdempotencyKey: params.batchIdempotencyKey,
    executeCommandFn,
  })

  return seen
}

describe('resolveSyncPushIdempotencyKey', () => {
  it('namespaces a batch key with the command index', () => {
    expect(resolveSyncPushIdempotencyKey({ batchKey: 'batch-1', index: 0 })).toBe('batch-1:0')
    expect(resolveSyncPushIdempotencyKey({ batchKey: 'batch-1', index: 42 })).toBe('batch-1:42')
  })

  it('prefers the client-owned per-command key over the batch-derived one', () => {
    expect(
      resolveSyncPushIdempotencyKey({ batchKey: 'batch-1', commandKey: 'device-cmd-9', index: 3 })
    ).toBe('device-cmd-9')
  })

  it('returns no key for a blank batch key or blank command key', () => {
    expect(resolveSyncPushIdempotencyKey({ batchKey: '   ', index: 1 })).toBeUndefined()
    expect(resolveSyncPushIdempotencyKey({ commandKey: '', index: 1 })).toBeUndefined()
    expect(resolveSyncPushIdempotencyKey({ index: 1 })).toBeUndefined()
  })
})

describe('executeSyncPushCommands key threading', () => {
  it('gives every command in a keyed batch its own distinct key', async () => {
    const envelopes = await capturedEnvelopes({
      batchIdempotencyKey: 'batch-1',
      commands: [
        { type: 'createEntry', payload: { slug: 'a' } },
        { type: 'createEntry', payload: { slug: 'b' } },
        { type: 'createEntry', payload: { slug: 'c' } },
      ],
    })

    expect(envelopes.map((envelope) => envelope.idempotencyKey)).toEqual([
      'batch-1:0',
      'batch-1:1',
      'batch-1:2',
    ])
  })

  it('keeps a client-supplied per-command key and falls back to the batch key only when absent', async () => {
    const envelopes = await capturedEnvelopes({
      batchIdempotencyKey: 'batch-1',
      commands: [
        { type: 'createEntry', payload: { slug: 'a' }, idempotencyKey: 'client-a' },
        { type: 'createEntry', payload: { slug: 'b' } },
      ],
    })

    expect(envelopes.map((envelope) => envelope.idempotencyKey)).toEqual(['client-a', 'batch-1:1'])
  })

  it('sends no key at all for a keyless push, so the engine behaviour is unchanged', async () => {
    const envelopes = await capturedEnvelopes({
      commands: [{ type: 'createEntry', payload: { slug: 'a' } }],
    })

    expect(envelopes[0]?.idempotencyKey).toBeUndefined()
  })

  it('marks only a stored outcome as replayed, never a fresh execution', async () => {
    const prior = '2020-01-01T00:00:00.000Z'
    const commands = [{ type: 'createEntry', payload: { slug: 'a' } }]

    const fresh = await executeSyncPushCommands({
      commands,
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-1',
      tenantScope: 'tenant-1',
      batchIdempotencyKey: 'batch-1',
      executeCommandFn: vi.fn(async () => successResult(new Date().toISOString())),
    })
    expect(fresh[0]).not.toHaveProperty('replayed')

    const cached = await executeSyncPushCommands({
      commands,
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-1',
      tenantScope: 'tenant-1',
      batchIdempotencyKey: 'batch-1',
      executeCommandFn: vi.fn(async () => successResult(prior)),
    })
    expect(cached[0]?.replayed).toBe(true)
    // A keyless command is never deduped by the engine, so it is never replayed.
    const keyless = await executeSyncPushCommands({
      commands,
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-1',
      tenantScope: 'tenant-1',
      executeCommandFn: vi.fn(async () => successResult(prior)),
    })
    expect(keyless[0]).not.toHaveProperty('replayed')
  })

  it('does not call an in-flight reservation a replay', async () => {
    // The engine answers a concurrent duplicate from the still-'pending' row and
    // stamps it with the FIRST request's executedAt. Labelling that `replayed`
    // would tell the client the key is finished and the command may be retired,
    // when it may still fail in the other request.
    const results = await executeSyncPushCommands({
      commands: [{ type: 'createEntry', payload: { slug: 'a' } }],
      userId: 'u1',
      db,
      kv,
      syncChannel: 'tenant-1',
      tenantScope: 'tenant-1',
      batchIdempotencyKey: 'batch-1',
      executeCommandFn: vi.fn(async () => ({
        commandId: 'c1',
        type: 'createEntry' as const,
        status: 'failed' as const,
        error: { code: 'CONCURRENT_REQUEST', message: 'currently processing' },
        executedAt: '2020-01-01T00:00:00.000Z',
      })),
    })

    expect(results[0]).not.toHaveProperty('replayed')
    expect(results[0]?.status).toBe('failed')
    expect(results[0]?.error?.code).toBe('CONCURRENT_REQUEST')
  })
})

