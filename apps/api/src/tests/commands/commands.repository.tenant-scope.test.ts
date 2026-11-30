import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

const { commandsRepository } = await import(`../../commands/commands.repository?bypass=${Date.now()}`)

function scalarValues(node: unknown): unknown[] {
  const out: unknown[] = []
  const seen = new Set<unknown>()
  const walk = (current: unknown) => {
    if (!current || typeof current !== 'object' || seen.has(current)) return
    seen.add(current)
    const record = current as Record<string, unknown>
    if ('value' in record && !Array.isArray(record.value)) {
      out.push(record.value)
      return
    }
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) walk(chunk)
    }
  }
  walk(node)
  return out
}

/** processed_commands double that applies the WHERE params it is handed. */
function makeDb(rows: Record<string, unknown>[]) {
  const whereParams: unknown[][] = []
  const db = {
    select: () => ({
      from: () => ({
        where: (predicate: unknown) => {
          const values = scalarValues(predicate)
          whereParams.push(values)
          const matched = rows.filter((row) => {
            if (String(row.id) !== String(values[0])) return false
            return values.length < 2 || String(row.tenantScope ?? '') === String(values[1])
          })
          return { limit: async () => matched }
        },
      }),
    }),
    whereParams,
  }
  return db as unknown as Database & { whereParams: unknown[][] }
}

const TENANT_B_ROW = {
  id: 'idem_shared-key',
  commandType: 'deleteEntry',
  payload: { entryId: 'entry-of-tenant-b' },
  actor: { userId: 'other', source: 'admin' },
  result: { leaked: 'tenant-b-data' },
  status: 'success',
  tenantScope: 'tenant-b',
  executedAt: '2026-06-08T00:00:00.000Z',
}

const envelope: CommandEnvelope = {
  type: 'createEntry',
  payload: { collectionId: 'c1' },
  actor: { userId: 'u1', source: 'admin' },
  timestamp: '2026-06-08T00:00:00.000Z',
}

describe('commandsRepository.findById tenant scoping', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('returns null when the caller scope does not own the row', async () => {
    const found = await commandsRepository.findById(makeDb([TENANT_B_ROW]), 'idem_shared-key', 'tenant-a')
    expect(found).toBeNull()
  })

  it('returns the row for the owning scope', async () => {
    const found = await commandsRepository.findById(makeDb([TENANT_B_ROW]), 'idem_shared-key', 'tenant-b')
    expect(found?.result).toEqual({ leaked: 'tenant-b-data' })
  })

  it('scopes the predicate by id and tenant for a tenant caller', async () => {
    const db = makeDb([TENANT_B_ROW])
    await commandsRepository.findById(db, 'idem_shared-key', 'tenant-a')
    expect(db.whereParams).toEqual([['idem_shared-key', 'tenant-a']])
  })

  it('filters on the id column only for the unscoped (global) namespace', async () => {
    const db = makeDb([{ ...TENANT_B_ROW, tenantScope: null }])
    const found = await commandsRepository.findById(db, 'idem_shared-key', null)
    expect(found?.id).toBe('idem_shared-key')
    expect(db.whereParams).toEqual([['idem_shared-key']])
  })

  it('keeps the two-argument call working for internal unscoped lookups', async () => {
    const found = await commandsRepository.findById(makeDb([TENANT_B_ROW]), 'idem_shared-key')
    expect(found?.id).toBe('idem_shared-key')
  })

  it('guards the terminal-state check against the caller scope, not any tenant', async () => {
    const findByIdSpy = vi.spyOn(commandsRepository, 'findById').mockResolvedValue(null)
    const inserts: Record<string, unknown>[] = []
    const db = {
      insert: () => ({
        values: () => {
          const builder = Promise.resolve([]) as Promise<unknown[]> & {
            onConflictDoUpdate?: (args: { target: unknown; set: Record<string, unknown> }) => Promise<unknown[]>
          }
          builder.onConflictDoUpdate = async ({ set }) => {
            inserts.push(set)
            return []
          }
          return builder
        },
      }),
    } as unknown as Database

    await commandsRepository.insertProcessedCommand({
      db,
      commandId: 'tenant-a:idem_shared-key',
      envelope,
      status: 'success',
      tenantScope: 'tenant-a',
      result: { ok: true },
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    expect(findByIdSpy).toHaveBeenCalledWith(db, 'tenant-a:idem_shared-key', 'tenant-a')
    expect(inserts[0]?.status).toBe('success')
  })
})
