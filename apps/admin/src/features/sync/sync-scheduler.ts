import { resolveApiBasePath } from '@/lib/api-base-path'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { prefixTenantPath } from '@/lib/tenant-path'
import { syncStateKey } from './command-scope'
import { db } from './local-db'
import { sync } from './sync-engine'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

/**
 * Sync scheduler state
 */
let syncInterval: ReturnType<typeof setInterval> | null = null
let syncEventSource: EventSource | null = null
let syncEventReconnectTimeout: ReturnType<typeof setTimeout> | null = null
let syncEventDebounceTimeout: ReturnType<typeof setTimeout> | null = null
let initialSyncTimeout: ReturnType<typeof setTimeout> | null = null
let isOnlineListenerAttached = false
let currentBackoffDelay = 1000 // Start at 1 second
const MAX_BACKOFF_DELAY = 60000 // Max 60 seconds
const DEFAULT_SYNC_INTERVAL = 30000 // 30 seconds
const SSE_DEBOUNCE_MS = 300
const SSE_INITIAL_RECONNECT_DELAY = 1000
const SSE_MAX_RECONNECT_DELAY = 30000
let currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY

function getSyncStreamUrl(): string {
  const tenantPath = prefixTenantPath('/admin/sync/stream', getCurrentTenantSlug())
  return `${resolveApiBasePath()}${tenantPath}`
}

/**
 * Cross-tab single flight for the command queue
 * ------------------------------------------------
 *
 * `commandQueue` lives in one shared IndexedDB database (`edgecms`), so every
 * open admin tab reads and drains the *same* pending rows. The only guard this
 * module had before was `useSyncStore`, which is per-tab Zustand state with no
 * `persist` middleware — two tabs therefore dispatched the same queued mutation
 * twice, and because the SSE `change` stream wakes every other tab's sync ~300 ms
 * after a push, the second attempt lands on the same tick rather than the next
 * 30 s one.
 *
 * `navigator.locks` is the platform primitive for exactly this: a named lock
 * scoped to the origin, held for as long as the callback's promise is pending,
 * and released by the browser if the holding document crashes, navigates away or
 * is closed. `{ ifAvailable: true }` turns it into a try-lock so a contending tab
 * resolves immediately instead of queueing behind work it has nothing to add to.
 *
 * The lock is the layer that provides *single flight across tabs*. The
 * compare-and-set claim in `sync-engine.ts` is the layer that makes a lost race a
 * no-op instead of a double send; see `claimPendingQueueItem` there.
 */
export const QUEUE_LOCK_NAME = 'edgecms:command-queue-drain'

type QueueLockHandle = { readonly name: string } | undefined

/** The slice of `LockManager` this module uses. */
type QueueLockManager = {
  request<T>(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: QueueLockHandle) => Promise<T> | T
  ): Promise<T>
}

/** A tab's own cheap "am I already draining?" short-circuit. */
export type TabDrainGuard = {
  isDraining: () => boolean
}

export type QueueDrainOutcome<T> =
  | { ran: true; value: T }
  | { ran: false; reason: 'tab-draining' | 'other-tab-holds-queue' }

type DrainAttempt<U> = { granted: false; tabBusy: boolean } | { granted: true; value: U }

function getQueueLockManager(): QueueLockManager | undefined {
  if (typeof navigator === 'undefined') return undefined
  const locks = (navigator as { locks?: QueueLockManager }).locks
  return locks && typeof locks.request === 'function' ? locks : undefined
}

/**
 * Run `drain` in at most one tab at a time.
 *
 * Semantics that matter:
 * - Contention is **normal**, not an error. A tab that fails to acquire the lock
 *   runs nothing, writes nothing, and returns `{ ran: false }` — the caller must
 *   not treat that as "the queue drained", because it says nothing about the
 *   queue. It only says this tab did not touch it.
 * - `drain` is responsible for its own state writes; this function deliberately
 *   does not wrap them, so a failure status set inside `drain` is not clobbered.
 * - The lock releases when `drain`'s promise settles, including when it rejects.
 */
export async function withQueueDrainLock<T>(
  tab: TabDrainGuard,
  drain: () => Promise<T>
): Promise<QueueDrainOutcome<T>> {
  // Short-circuit first: same-tab re-entrancy (interval tick racing a manual
  // sync) never needs to reach the lock manager at all.
  if (tab.isDraining()) return { ran: false, reason: 'tab-draining' }

  const locks = getQueueLockManager()

  // No Web Locks support. The fallback is *today's behaviour, unchanged*: the
  // caller's per-tab guard only. A hand-rolled lease (localStorage + heartbeat)
  // would be a second mechanism with its own failure mode — stale leases that
  // wedge the queue until a timeout, which is worse than the current duplicate
  // dispatch for every route that is convergent (PUT/DELETE). Ships nothing new,
  // loses nothing new.
  if (!locks) return { ran: true, value: await drain() }

  const attempt = await locks.request<DrainAttempt<T>>(
    QUEUE_LOCK_NAME,
    { mode: 'exclusive', ifAvailable: true },
    async (handle): Promise<DrainAttempt<T>> => {
      // `undefined` handle == another tab holds it. Do not queue, do not run.
      if (handle === undefined) return { granted: false, tabBusy: false }
      // The grant is asynchronous: this tab may have started its own drain in
      // the meantime. Give the lock back rather than run a second sync in-process.
      if (tab.isDraining()) return { granted: false, tabBusy: true }
      // The lock is released by the platform as soon as this promise settles,
      // so a rejecting `drain` cannot strand the queue behind a dead holder.
      return { granted: true, value: await drain() }
    }
  )

  if (attempt.granted) return { ran: true, value: attempt.value }
  return {
    ran: false,
    reason: attempt.tabBusy ? 'tab-draining' : 'other-tab-holds-queue',
  }
}

function clearSyncEventReconnectTimeout() {
  if (syncEventReconnectTimeout !== null) {
    clearTimeout(syncEventReconnectTimeout)
    syncEventReconnectTimeout = null
  }
}

function clearSyncEventDebounceTimeout() {
  if (syncEventDebounceTimeout !== null) {
    clearTimeout(syncEventDebounceTimeout)
    syncEventDebounceTimeout = null
  }
}

function clearInitialSyncTimeout() {
  if (initialSyncTimeout !== null) {
    clearTimeout(initialSyncTimeout)
    initialSyncTimeout = null
  }
}

function closeSyncEventSource() {
  if (syncEventSource !== null) {
    syncEventSource.close()
    syncEventSource = null
  }
}

function scheduleSyncFromEvent() {
  if (syncEventDebounceTimeout !== null) return

  syncEventDebounceTimeout = setTimeout(() => {
    syncEventDebounceTimeout = null
    if (!navigator.onLine) return
    triggerSync().catch((error) => {
      logger.error('Sync failed after SSE change event:', error)
    })
  }, SSE_DEBOUNCE_MS)
}

function scheduleSseReconnect() {
  if (syncInterval === null || !navigator.onLine) return
  if (syncEventReconnectTimeout !== null) return

  syncEventReconnectTimeout = setTimeout(() => {
    syncEventReconnectTimeout = null
    startSyncEventStream()
  }, currentSseReconnectDelay)

  currentSseReconnectDelay = Math.min(currentSseReconnectDelay * 2, SSE_MAX_RECONNECT_DELAY)
}

function startSyncEventStream() {
  if (typeof EventSource === 'undefined') return
  if (syncEventSource !== null) return

  clearSyncEventReconnectTimeout()
  const source = new EventSource(getSyncStreamUrl(), { withCredentials: true })
  syncEventSource = source

  source.addEventListener('change', scheduleSyncFromEvent as EventListener)

  source.addEventListener('connected', () => {
    currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY
  })

  source.onerror = () => {
    if (syncEventSource !== source) {
      return
    }
    closeSyncEventSource()
    scheduleSseReconnect()
  }
}

/**
 * Execute a sync operation with error handling and state updates
 *
 * Owns every status write for one sync tick. `setStatus('syncing')` happens
 * synchronously before the first await so the per-tab guard cannot be raced by a
 * second caller in this same tab.
 */
async function drainQueueOnce(): Promise<void> {
  const store = useSyncStore.getState()

  try {
    store.setStatus('syncing')
    store.setError(null)

    const summary = await sync()

    // Update last sync time
    const syncState = await db.syncState.get(syncStateKey(getCurrentTenantSlug()))
    if (syncState?.lastSyncAt) {
      store.setLastSyncAt(syncState.lastSyncAt)
    }

    // Refresh counts
    await store.refreshCounts()

    // Reset status to idle
    store.setStatus('idle')

    // Reset backoff on successful sync
    currentBackoffDelay = 1000

    logger.info('Sync completed:', summary)
  } catch (error) {
    logger.error('Sync failed:', error)
    store.setStatus('error')
    store.setError(error instanceof Error ? error.message : 'Unknown sync error')

    // Apply exponential backoff
    currentBackoffDelay = Math.min(currentBackoffDelay * 2, MAX_BACKOFF_DELAY)
  }
}

/**
 * Execute a sync operation with error handling and state updates
 */
async function executeSyncWithStateUpdates(): Promise<void> {
  const store = useSyncStore.getState()

  // An offline tab has nothing to push and would only turn its own failed replay
  // into a spurious 'error' that hides the real 'offline' state. Note this stays
  // ahead of the lock: an offline tab must not occupy the shared lock at all.
  if (store.status === 'offline') {
    return
  }

  const outcome = await withQueueDrainLock(
    // Re-read the store rather than closing over the snapshot above: the lock
    // grant is asynchronous, so this tab may have started syncing since.
    { isDraining: () => useSyncStore.getState().status === 'syncing' },
    drainQueueOnce
  )

  if (!outcome.ran) {
    // Nothing was drained *by this tab*. Reporting success here would be the
    // "I found nothing, therefore there was nothing" bug in another costume, so
    // this branch writes no status, no error, no lastSyncAt and no backoff — it
    // just waits for the next tick, the next SSE event, or the queue's own
    // badge refresh. Contention is normal; keep it below the noise floor.
    logger.debug(
      outcome.reason === 'other-tab-holds-queue'
        ? 'Sync skipped: another tab is draining the shared command queue'
        : 'Sync skipped: this tab is already syncing'
    )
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
    logger.info(`Sync delayed by backoff: ${currentBackoffDelay}ms`)
    await new Promise((resolve) => setTimeout(resolve, currentBackoffDelay))
  }

  await executeSyncWithStateUpdates()
}

/**
 * Handle online event - trigger sync when connection is restored
 */
function handleOnline() {
  const store = useSyncStore.getState()
  logger.info('Network connection restored')
  store.setStatus('idle')
  currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY
  startSyncEventStream()

  // Trigger sync after a short delay to allow connection to stabilize
  setTimeout(() => {
    triggerSync().catch((error) => {
      logger.error('Auto-sync on reconnect failed:', error)
    })
  }, 1000)
}

/**
 * Handle offline event - update status
 */
function handleOffline() {
  const store = useSyncStore.getState()
  logger.info('Network connection lost')
  store.setStatus('offline')
  store.setError('Network connection unavailable')
  closeSyncEventSource()
  clearSyncEventReconnectTimeout()
  clearSyncEventDebounceTimeout()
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
    logger.warn('Sync scheduler already started')
    return
  }

  logger.info(`Starting sync scheduler with interval: ${intervalMs}ms`)

  // Set initial online/offline status
  const store = useSyncStore.getState()
  if (!navigator.onLine) {
    store.setStatus('offline')
  }
  void store.refreshCounts()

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
        logger.error('Periodic sync failed:', error)
      })
    }
  }, intervalMs)

  if (navigator.onLine) {
    startSyncEventStream()
  }

  // Trigger initial sync if online
  if (navigator.onLine) {
    clearInitialSyncTimeout()
    initialSyncTimeout = setTimeout(() => {
      initialSyncTimeout = null
      triggerSync().catch((error) => {
        logger.error('Initial sync failed:', error)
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
  logger.info('Stopping sync scheduler')

  // Clear interval
  if (syncInterval !== null) {
    clearInterval(syncInterval)
    syncInterval = null
  }

  closeSyncEventSource()
  clearSyncEventReconnectTimeout()
  clearSyncEventDebounceTimeout()
  clearInitialSyncTimeout()

  // Remove event listeners
  if (isOnlineListenerAttached) {
    window.removeEventListener('online', handleOnline)
    window.removeEventListener('offline', handleOffline)
    isOnlineListenerAttached = false
  }

  // Reset backoff
  currentBackoffDelay = 1000
  currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY
}

/**
 * Check if the sync scheduler is currently running
 */
export function isSyncSchedulerRunning(): boolean {
  return syncInterval !== null
}
