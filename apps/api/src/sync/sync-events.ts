import { logger } from '@/observability/logger'

export type SyncEvent = {
  type: 'change'
  timestamp: string
}

const DEFAULT_SYNC_CHANNEL = 'global'
const WILDCARD_SYNC_CHANNEL = '*'

type SyncEventListener = (event: SyncEvent) => void

const channelListeners = new Map<string, Set<SyncEventListener>>()

function getChannelListeners(channel: string): Set<SyncEventListener> {
  const listeners = channelListeners.get(channel)
  if (listeners) return listeners

  const next = new Set<SyncEventListener>()
  channelListeners.set(channel, next)
  return next
}

export function subscribeSyncEvents(
  listener: SyncEventListener,
  channel: string = DEFAULT_SYNC_CHANNEL
): () => void {
  const listeners = getChannelListeners(channel)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      channelListeners.delete(channel)
    }
  }
}

/** Listeners for a channel plus the wildcard channel (unless it IS the wildcard). */
function collectListeners(channel: string): Set<SyncEventListener> {
  const targets = new Set<SyncEventListener>(channelListeners.get(channel) ?? [])
  if (channel !== WILDCARD_SYNC_CHANNEL) {
    for (const listener of channelListeners.get(WILDCARD_SYNC_CHANNEL) ?? []) {
      targets.add(listener)
    }
  }
  return targets
}

export function publishSyncEvent(event: SyncEvent, channel: string = DEFAULT_SYNC_CHANNEL): void {
  const targets = collectListeners(channel)
  if (targets.size === 0) return

  for (const listener of targets) {
    try {
      listener(event)
    } catch (err) {
      logger.error('sync_event_listener_failed', { error: err instanceof Error ? err.message : String(err) })
    }
  }
}
