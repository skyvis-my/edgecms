import { useEffect } from 'react'
import { startSyncScheduler, stopSyncScheduler } from './sync-scheduler'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const refreshCounts = useSyncStore((state) => state.refreshCounts)
  const setStatus = useSyncStore((state) => state.setStatus)

  useEffect(() => {
    logger.info('SyncProvider: Initializing sync engine')

    if (!navigator.onLine) {
      setStatus('offline')
    }

    refreshCounts().catch((error) => {
      logger.error('Failed to refresh initial sync counts:', error)
    })

    startSyncScheduler()

    return () => {
      logger.info('SyncProvider: Stopping sync engine')
      stopSyncScheduler()
    }
  }, [refreshCounts, setStatus])

  return <>{children}</>
}
