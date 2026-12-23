import { resolveApiBasePath } from '@/lib/api-base-path'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { syncStateKey } from './command-scope'
import { prefixTenantPath } from '@/lib/tenant-path'
import { db } from './local-db'
import { sync } from './sync-engine'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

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


/** R35 P2-14: cross-tab drain lock (MAIN withQueueDrainLock parity). */
type QueueLockHandle = { readonly name: string } | undefined
type QueueLockManager = {
  request<T>(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: QueueLockHandle) => Promise<T> | T
  ): Promise<T>
}

function getQueueLockManager(): QueueLockManager | undefined {
  if (typeof navigator === 'undefined') return undefined
  const locks = (navigator as { locks?: QueueLockManager }).locks
  return locks && typeof locks.request === 'function' ? locks : undefined
}

async function runSyncUnderCrossTabLock<T>(run: () => Promise<T>): Promise<T | null> {
  const locks = getQueueLockManager()
  if (!locks) return run()
  return locks.request<T | null>(
    'edgecms:command-queue-drain',
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return null
      return run()
    }
  )
}

async function executeSyncWithStateUpdates(): Promise<void> {
  const store = useSyncStore.getState()

  if (store.status === 'syncing' || store.status === 'offline') {
    return
  }

  try {
    store.setStatus('syncing')
    store.setError(null)

    const summary = await runSyncUnderCrossTabLock(() => sync())
    if (summary === null) {
      // Another tab holds the drain lock — leave queue state to it.
      store.setStatus('idle')
      return
    }

    const syncState = await db.syncState.get(syncStateKey(getCurrentTenantSlug()))
    if (syncState?.lastSyncAt) {
      store.setLastSyncAt(syncState.lastSyncAt)
    }

    await store.refreshCounts()

    store.setStatus('idle')

    currentBackoffDelay = 1000

    logger.info('Sync completed:', summary)
  } catch (error) {
    logger.error('Sync failed:', error)
    store.setStatus('error')
    store.setError(error instanceof Error ? error.message : 'Unknown sync error')

    currentBackoffDelay = Math.min(currentBackoffDelay * 2, MAX_BACKOFF_DELAY)
  }
}

export async function triggerSync(): Promise<void> {
  if (currentBackoffDelay > 1000) {
    logger.info(`Sync delayed by backoff: ${currentBackoffDelay}ms`)
    await new Promise((resolve) => setTimeout(resolve, currentBackoffDelay))
  }

  await executeSyncWithStateUpdates()
}

function handleOnline() {
  const store = useSyncStore.getState()
  logger.info('Network connection restored')
  store.setStatus('idle')
  currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY
  startSyncEventStream()

  setTimeout(() => {
    triggerSync().catch((error) => {
      logger.error('Auto-sync on reconnect failed:', error)
    })
  }, 1000)
}

function handleOffline() {
  const store = useSyncStore.getState()
  logger.info('Network connection lost')
  store.setStatus('offline')
  store.setError('Network connection unavailable')
  closeSyncEventSource()
  clearSyncEventReconnectTimeout()
  clearSyncEventDebounceTimeout()
}

export function startSyncScheduler(intervalMs: number = DEFAULT_SYNC_INTERVAL): void {
  if (syncInterval !== null) {
    logger.warn('Sync scheduler already started')
    return
  }

  logger.info(`Starting sync scheduler with interval: ${intervalMs}ms`)

  const store = useSyncStore.getState()
  if (!navigator.onLine) {
    store.setStatus('offline')
  }
  void store.refreshCounts()

  if (!isOnlineListenerAttached) {
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    isOnlineListenerAttached = true
  }

  syncInterval = setInterval(() => {
    if (navigator.onLine) {
      executeSyncWithStateUpdates().catch((error) => {
        logger.error('Periodic sync failed:', error)
      })
    }
  }, intervalMs)

  if (navigator.onLine) {
    startSyncEventStream()
  }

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

export function stopSyncScheduler(): void {
  logger.info('Stopping sync scheduler')

  if (syncInterval !== null) {
    clearInterval(syncInterval)
    syncInterval = null
  }

  closeSyncEventSource()
  clearSyncEventReconnectTimeout()
  clearSyncEventDebounceTimeout()
  clearInitialSyncTimeout()

  if (isOnlineListenerAttached) {
    window.removeEventListener('online', handleOnline)
    window.removeEventListener('offline', handleOffline)
    isOnlineListenerAttached = false
  }

  currentBackoffDelay = 1000
  currentSseReconnectDelay = SSE_INITIAL_RECONNECT_DELAY
}
