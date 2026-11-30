import { beforeAll, describe, expect, it } from 'bun:test'
import '../../../test-utils/setup'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * These tests run against real Dexie on fake-indexeddb (no db mock) because the
 * defect is the *storage layout*: a single unscoped command-queue namespace means
 * a tenant switch can read, count and replay another tenant's queued work.
 */

type LegacyRecord = {
  id?: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
}

const DB_NAME = 'edgecms'

function openLegacyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 5)
    request.onupgradeneeded = () => {
      const database = request.result
      // Mirrors the version(5) schema of src/features/sync/local-db.ts.
      const stores: Record<string, { keyPath: string; autoIncrement?: boolean; indexes: string[] }> =
        {
          collections: { keyPath: 'id', indexes: ['slug'] },
          entries: { keyPath: 'id', indexes: ['collectionId', 'slug', 'status'] },
          assets: { keyPath: 'id', indexes: ['filename', 'mimeType', 'createdAt'] },
          schemaSnapshots: { keyPath: 'id', indexes: ['tenantId', 'schemaVersion', 'createdAt'] },
          relations: { keyPath: 'id', indexes: ['sourceEntryId', 'targetEntryId'] },
          commandQueue: {
            keyPath: 'id',
            autoIncrement: true,
            indexes: ['status', 'createdAt'],
          },
          syncState: { keyPath: 'id', indexes: [] },
          mediaQueue: { keyPath: 'id', autoIncrement: true, indexes: ['status', 'createdAt', 'type'] },
        }
      for (const [name, spec] of Object.entries(stores)) {
        if (database.objectStoreNames.contains(name)) continue
        const store = database.createObjectStore(name, {
          keyPath: spec.keyPath,
          autoIncrement: spec.autoIncrement === true,
        })
        for (const index of spec.indexes) store.createIndex(index, index)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function putLegacyRecords(records: LegacyRecord[]): Promise<void> {
  return openLegacyDatabase().then(
    (database) =>
      new Promise<void>((resolve, reject) => {
        const transaction = database.transaction('commandQueue', 'readwrite')
        const store = transaction.objectStore('commandQueue')
        for (const record of records) store.add(record as never)
        transaction.oncomplete = () => {
          database.close()
          resolve()
        }
        transaction.onerror = () => {
          database.close()
          reject(transaction.error)
        }
      })
  )
}

function httpEnvelope(path: string) {
  return {
    type: 'httpMutation',
    payload: { method: 'POST', path, body: {} },
    actor: { userId: 'local', source: 'admin' },
    timestamp: '2026-01-15T10:00:00.000Z',
  }
}

// Seed BEFORE the local-db module is imported so the version(6) upgrade runs
// over records that predate tenant scoping.
await putLegacyRecords([
  {
    envelope: httpEnvelope('/admin/entries/legacy-one'),
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
  },
  {
    envelope: httpEnvelope('/admin/entries/legacy-two'),
    status: 'conflicted',
    createdAt: '2026-01-15T10:00:01.000Z',
  },
])

const {
  db,
  GLOBAL_TENANT_SCOPE,
  UNASSIGNED_TENANT_SCOPE,
  countCommandsForCurrentTenant,
  countUnassignedCommands,
  currentCommandScope,
  listConflictsForCurrentTenant,
  syncStateKey,
} = await import(`./local-db?tenancy=${Date.now()}`)

describe('command queue tenant scoping (storage layer)', () => {
  beforeAll(async () => {
    await db.commandQueue.bulkPut([
      {
        envelope: httpEnvelope('/admin/entries/acme-1'),
        tenantSlug: 'acme',
        status: 'pending',
        createdAt: '2026-01-15T11:00:00.000Z',
      },
      {
        envelope: httpEnvelope('/admin/entries/acme-2'),
        tenantSlug: 'acme',
        status: 'conflicted',
        createdAt: '2026-01-15T11:00:01.000Z',
      },
      {
        envelope: httpEnvelope('/admin/entries/beta-1'),
        tenantSlug: 'beta',
        status: 'pending',
        createdAt: '2026-01-15T11:00:02.000Z',
      },
      {
        envelope: httpEnvelope('/admin/entries/global-1'),
        tenantSlug: GLOBAL_TENANT_SCOPE,
        status: 'pending',
        createdAt: '2026-01-15T11:00:03.000Z',
      },
    ])
  })

  it('resolves the active tenant to its own storage scope', () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    expect(currentCommandScope()).toBe('acme')
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    expect(currentCommandScope()).toBe('beta')
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    expect(currentCommandScope()).toBe(GLOBAL_TENANT_SCOPE)
  })

  it('keeps a queued mutation invisible to another tenant', async () => {
    // The compound `[tenantSlug+status]` index is the namespace itself: this is
    // the exact read `pushPendingCommands` performs for the active scope.
    const pendingRead = (scope: string) =>
      db.commandQueue.where('[tenantSlug+status]').equals([scope, 'pending']).toArray()

    const acmePending = await pendingRead('acme')
    expect(acmePending.map((item) => item.tenantSlug)).toEqual(['acme'])
    expect(acmePending.every((item) => item.status === 'pending')).toBe(true)

    const betaPending = await pendingRead('beta')
    expect(betaPending.map((item) => item.tenantSlug)).toEqual(['beta'])
    expect(betaPending).not.toContainEqual(expect.objectContaining({ tenantSlug: 'acme' }))
  })

  it('counts only the active tenant queue', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    expect(await countCommandsForCurrentTenant('pending')).toBe(1)
    expect(await countCommandsForCurrentTenant('conflicted')).toBe(1)

    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    expect(await countCommandsForCurrentTenant('pending')).toBe(1)
    expect(await countCommandsForCurrentTenant('conflicted')).toBe(0)

    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    expect(await countCommandsForCurrentTenant('pending')).toBe(1)
  })

  it('lists only the active tenant conflicts', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    const acmeConflicts = await listConflictsForCurrentTenant()
    expect(acmeConflicts.map((item) => item.tenantSlug)).toEqual(['acme'])

    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    expect(await listConflictsForCurrentTenant()).toEqual([])
  })

  it('migrates records written before tenant scoping into the unassigned scope without dropping them', async () => {
    const all = await db.commandQueue.toArray()
    const legacy = all.filter((item) => item.tenantSlug === UNASSIGNED_TENANT_SCOPE)

    // Both seeded records survive the upgrade, so no offline work is destroyed.
    expect(legacy.length).toBe(2)
    expect(legacy.map((item) => item.status).sort()).toEqual(['conflicted', 'pending'])
    // They are not silently attributed to the global (super-admin) scope.
    expect(all.filter((item) => item.tenantSlug === GLOBAL_TENANT_SCOPE).length).toBe(1)
  })

  it('surfaces the unassigned scope without leaking it into a named tenant', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    expect(await countUnassignedCommands()).toBe(2)
    const acmeConflicts = await listConflictsForCurrentTenant()
    expect(acmeConflicts.some((item) => item.tenantSlug === UNASSIGNED_TENANT_SCOPE)).toBe(false)

    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    const globalConflicts = await listConflictsForCurrentTenant()
    expect(globalConflicts.some((item) => item.tenantSlug === UNASSIGNED_TENANT_SCOPE)).toBe(true)
  })

  it('keys the sync cursor per tenant', () => {
    expect(syncStateKey('acme')).toBe('tenant:acme')
    expect(syncStateKey('beta')).toBe('tenant:beta')
    expect(syncStateKey(null)).toBe('global')
  })
})
