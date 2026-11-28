import type { CommandEnvelope } from '@/features/commands/command-builder'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { db } from './local-db'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

export async function queueCommand(envelope: CommandEnvelope): Promise<void> {
  const tenantSlug = getCurrentTenantSlug()

  try {
    await db.commandQueue.add({
      envelope: envelope as unknown as Record<string, unknown>,
      tenantSlug,
      status: 'pending',
      createdAt: new Date().toISOString(),
    })

    const store = useSyncStore.getState()
    await store.refreshCounts()

    logger.info('Command queued:', envelope.type)
  } catch (error) {
    logger.error('Failed to queue command:', error)
    throw error
  }
}
