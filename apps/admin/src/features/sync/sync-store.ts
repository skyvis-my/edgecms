import { create } from 'zustand'
import { ACTIVE_TENANT_STORAGE_KEY, TENANT_SWITCH_EVENT } from '@/lib/tenant-storage'
import { currentCommandScope } from './command-scope'
import { countCommandsForCurrentTenant, countUnassignedCommands, db } from './local-db'
import { logger } from '@/lib/logger'

/**
 * Sync status state machine
 * - idle: Not currently syncing
 * - syncing: Active sync in progress
 * - error: Last sync attempt failed
 * - offline: Network is offline
 */
export type SyncStatus = 'idle' | 'syncing' | 'error' | 'offline'

/**
 * Sync state store for UI components
 *
 * Tracks sync status, last sync time, and counts for pending/conflicted commands.
 * Used by the sync indicator UI and conflict resolution screens.
 */
interface SyncStore {
  status: SyncStatus
  lastSyncAt: string | null
  conflictCount: number
  pendingCount: number
  schemaSnapshotCount: number
  /** Queued commands with no provable tenant scope (never auto-synced). */
  unassignedCount: number
  /** Tenant scope `pendingCount` / `conflictCount` were measured for. */
  countsForScope: string
  error: string | null

  // Actions
  setStatus: (status: SyncStatus) => void
  setLastSyncAt: (date: string) => void
  setConflictCount: (count: number) => void
  setPendingCount: (count: number) => void
  setSchemaSnapshotCount: (count: number) => void
  setError: (error: string | null) => void
  refreshCounts: () => Promise<void>
}

/**
 * Zustand store for sync state management
 */
export const useSyncStore = create<SyncStore>((set) => ({
  status: 'idle',
  lastSyncAt: null,
  conflictCount: 0,
  pendingCount: 0,
  schemaSnapshotCount: 0,
  unassignedCount: 0,
  countsForScope: currentCommandScope(),
  error: null,

  setStatus: (status) => set({ status }),

  setLastSyncAt: (date) => set({ lastSyncAt: date }),

  setConflictCount: (count) => set({ conflictCount: count }),

  setPendingCount: (count) => set({ pendingCount: count }),

  setSchemaSnapshotCount: (count) => set({ schemaSnapshotCount: count }),

  setError: (error) => set({ error }),

  /**
   * Query Dexie for the pending and conflicted command counts of the active
   * tenant scope only. Counts are never carried over a tenant switch: the queue
   * of another tenant must not be listed (or replayed) from this one.
   * (Ticket 7: MAIN sync-store port — switch listeners, stale-result drop,
   * unassigned surfacing, error-to-zero reset.)
   */
  refreshCounts: async () => {
    const scope = currentCommandScope()
    try {
      const [pendingCount, conflictCount, schemaSnapshotCount, unassignedCount] =
        await Promise.all([
          countCommandsForCurrentTenant('pending'),
          countCommandsForCurrentTenant('conflicted'),
          db.schemaSnapshots.count(),
          countUnassignedCommands(),
        ])

      // A switch while the reads were in flight: drop the stale result.
      if (currentCommandScope() !== scope) {
        set({ pendingCount: 0, conflictCount: 0, unassignedCount: 0, countsForScope: scope })
        return
      }

      set({ pendingCount, conflictCount, schemaSnapshotCount, unassignedCount, countsForScope: scope })
    } catch (error) {
      logger.error('Failed to refresh sync counts:', error)
      // Unknown counts are shown as zero rather than as the previous tenant's.
      set({ pendingCount: 0, conflictCount: 0, unassignedCount: 0, countsForScope: scope })
    }
  },
}))

if (typeof window !== 'undefined') {
  const resetToActiveScope = () => {
    // Clear first so the badge cannot flash the previous tenant's totals while
    // the scoped re-read is still pending.
    useSyncStore.setState({
      pendingCount: 0,
      conflictCount: 0,
      unassignedCount: 0,
      countsForScope: currentCommandScope(),
    })
    void useSyncStore.getState().refreshCounts()
  }

  window.addEventListener(TENANT_SWITCH_EVENT, resetToActiveScope)
  window.addEventListener('storage', (event) => {
    if (event.key === ACTIVE_TENANT_STORAGE_KEY) resetToActiveScope()
  })
}
