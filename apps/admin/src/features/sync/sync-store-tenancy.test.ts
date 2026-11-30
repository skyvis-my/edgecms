import { beforeEach, describe, expect, it } from 'bun:test'
import '../../../test-utils/setup'
import { ACTIVE_TENANT_STORAGE_KEY, setCurrentTenantSlug } from '@/lib/tenant-storage'

// Real Dexie on fake-indexeddb: the point of this suite is that the header badge
// reports the *scoped* queue, so the storage layer must not be mocked away.
const { db, UNASSIGNED_TENANT_SCOPE } = await import(`./local-db?storeTenancy=${Date.now()}`)
const { useSyncStore } = await import(`./sync-store?tenancy=${Date.now()}`)

function envelope(label: string) {
  return {
    type: 'httpMutation',
    payload: { method: 'POST', path: `/admin/entries/${label}`, body: {} },
    actor: { userId: 'local', source: 'admin' },
    timestamp: '2026-01-15T10:00:00.000Z',
  }
}

describe('sync store tenant-scoped counts', () => {
  beforeEach(async () => {
    useSyncStore.setState({
      status: 'idle',
      lastSyncAt: null,
      conflictCount: 0,
      pendingCount: 0,
      schemaSnapshotCount: 0,
      unassignedCount: 0,
      error: null,
    })
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    await db.commandQueue.clear()
    await db.commandQueue.bulkPut([
      {
        envelope: envelope('acme-pending'),
        tenantSlug: 'acme',
        status: 'pending',
        createdAt: '2026-01-15T11:00:00.000Z',
      },
      {
        envelope: envelope('acme-conflicted'),
        tenantSlug: 'acme',
        status: 'conflicted',
        createdAt: '2026-01-15T11:00:01.000Z',
      },
      {
        envelope: envelope('beta-pending'),
        tenantSlug: 'beta',
        status: 'pending',
        createdAt: '2026-01-15T11:00:02.000Z',
      },
      {
        envelope: envelope('beta-pending-2'),
        tenantSlug: 'beta',
        status: 'pending',
        createdAt: '2026-01-15T11:00:03.000Z',
      },
      {
        envelope: envelope('legacy-pending'),
        tenantSlug: UNASSIGNED_TENANT_SCOPE,
        status: 'pending',
        createdAt: '2026-01-15T11:00:04.000Z',
      },
    ])
  })

  it('counts only the active tenant queue', async () => {
    setCurrentTenantSlug('acme')
    await useSyncStore.getState().refreshCounts()

    expect(useSyncStore.getState().pendingCount).toBe(1)
    expect(useSyncStore.getState().conflictCount).toBe(1)
    expect(useSyncStore.getState().countsForScope).toBe('acme')

    setCurrentTenantSlug('beta')
    await useSyncStore.getState().refreshCounts()

    expect(useSyncStore.getState().pendingCount).toBe(2)
    expect(useSyncStore.getState().conflictCount).toBe(0)
  })

  it('drops the previous tenant counts immediately on a tenant switch', async () => {
    setCurrentTenantSlug('acme')
    await useSyncStore.getState().refreshCounts()
    expect(useSyncStore.getState().pendingCount).toBe(1)

    setCurrentTenantSlug('beta')
    // The switch handler clears synchronously; without it the acme badge would
    // stay visible until the next scheduled sync (up to 30s).
    expect(useSyncStore.getState().pendingCount).toBe(0)
    expect(useSyncStore.getState().conflictCount).toBe(0)

    await useSyncStore.getState().refreshCounts()
    expect(useSyncStore.getState().pendingCount).toBe(2)
  })

  it('reports unscoped queue records separately instead of adding them to a tenant', async () => {
    setCurrentTenantSlug('acme')
    await useSyncStore.getState().refreshCounts()
    expect(useSyncStore.getState().unassignedCount).toBe(1)

    setCurrentTenantSlug(null)
    await useSyncStore.getState().refreshCounts()
    // The unscoped view still sees them, which is what keeps them recoverable.
    expect(useSyncStore.getState().unassignedCount).toBe(1)
    expect(useSyncStore.getState().pendingCount).toBe(0)
  })
})
