export type SyncEvent = {
  type: 'change'
  timestamp: string
}

const DEFAULT_SYNC_CHANNEL = 'global'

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

export function publishSyncEvent(event: SyncEvent, channel: string = DEFAULT_SYNC_CHANNEL): void {
  const listeners = channelListeners.get(channel)
  if (!listeners || listeners.size === 0) return

  for (const listener of listeners) {
    try {
      listener(event)
    } catch (err) {
      console.error('Sync event listener failed:', err instanceof Error ? err.message : err)
    }
  }
}
