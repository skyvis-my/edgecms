import { db } from './local-db'
import { sync } from './sync-engine'
import { useSyncStore } from './sync-store'

/**
 * Sync scheduler state
 */
let syncInterval: ReturnType<typeof setInterval> | null = null
let isOnlineListenerAttached = false
let currentBackoffDelay = 1000 // Start at 1 second
const MAX_BACKOFF_DELAY = 60000 // Max 60 seconds
const DEFAULT_SYNC_INTERVAL = 30000 // 30 seconds

/**
 * Execute a sync operation with error handling and state updates
 */
async function executeSyncWithStateUpdates(): Promise<void> {
  const store = useSyncStore.getState()

  // Don't sync if already syncing or offline
  if (store.status === 'syncing' || store.status === 'offline') {
    return
  }

  try {
    store.setStatus('syncing')
    store.setError(null)

    const summary = await sync()

    // Update last sync time
    const syncState = await db.syncState.get('global')
    if (syncState?.lastSyncAt) {
      store.setLastSyncAt(syncState.lastSyncAt)
    }

    // Refresh counts
    await store.refreshCounts()

    // Reset status to idle
    store.setStatus('idle')

    // Reset backoff on successful sync
    currentBackoffDelay = 1000

    console.log('Sync completed:', summary)
  } catch (error) {
    console.error('Sync failed:', error)
    store.setStatus('error')
    store.setError(error instanceof Error ? error.message : 'Unknown sync error')

    // Apply exponential backoff
    currentBackoffDelay = Math.min(currentBackoffDelay * 2, MAX_BACKOFF_DELAY)
  }
}

/**
 * Trigger a manual sync operation
 *
 * Debounced to prevent rapid repeated syncs. Will wait for backoff delay
 * if previous sync failed.
 */
export async function triggerSync(): Promise<void> {
  // If there's an active backoff (after error), wait before syncing
  if (currentBackoffDelay > 1000) {
    console.log(`Sync delayed by backoff: ${currentBackoffDelay}ms`)
    await new Promise((resolve) => setTimeout(resolve, currentBackoffDelay))
  }

  await executeSyncWithStateUpdates()
}

/**
 * Handle online event - trigger sync when connection is restored
 */
function handleOnline() {
  const store = useSyncStore.getState()
  console.log('Network connection restored')
  store.setStatus('idle')

  // Trigger sync after a short delay to allow connection to stabilize
  setTimeout(() => {
    triggerSync().catch((error) => {
      console.error('Auto-sync on reconnect failed:', error)
    })
  }, 1000)
}

/**
 * Handle offline event - update status
 */
function handleOffline() {
  const store = useSyncStore.getState()
  console.log('Network connection lost')
  store.setStatus('offline')
  store.setError('Network connection unavailable')
}

/**
 * Start the sync scheduler
 *
 * - Registers online/offline event listeners
 * - Starts periodic background sync
 * - Sets initial online/offline status
 */
export function startSyncScheduler(intervalMs: number = DEFAULT_SYNC_INTERVAL): void {
  // Prevent double-start
  if (syncInterval !== null) {
    console.warn('Sync scheduler already started')
    return
  }

  console.log(`Starting sync scheduler with interval: ${intervalMs}ms`)

  // Set initial online/offline status
  const store = useSyncStore.getState()
  if (!navigator.onLine) {
    store.setStatus('offline')
  }

  // Register online/offline listeners
  if (!isOnlineListenerAttached) {
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    isOnlineListenerAttached = true
  }

  // Start periodic sync
  syncInterval = setInterval(() => {
    // Only sync if online
    if (navigator.onLine) {
      executeSyncWithStateUpdates().catch((error) => {
        console.error('Periodic sync failed:', error)
      })
    }
  }, intervalMs)

  // Trigger initial sync if online
  if (navigator.onLine) {
    setTimeout(() => {
      triggerSync().catch((error) => {
        console.error('Initial sync failed:', error)
      })
    }, 1000)
  }
}

/**
 * Stop the sync scheduler
 *
 * - Clears the periodic sync interval
 * - Removes online/offline event listeners
 */
export function stopSyncScheduler(): void {
  console.log('Stopping sync scheduler')

  // Clear interval
  if (syncInterval !== null) {
    clearInterval(syncInterval)
    syncInterval = null
  }

  // Remove event listeners
  if (isOnlineListenerAttached) {
    window.removeEventListener('online', handleOnline)
    window.removeEventListener('offline', handleOffline)
    isOnlineListenerAttached = false
  }

  // Reset backoff
  currentBackoffDelay = 1000
}

/**
 * Check if the sync scheduler is currently running
 */
export function isSyncSchedulerRunning(): boolean {
  return syncInterval !== null
}
