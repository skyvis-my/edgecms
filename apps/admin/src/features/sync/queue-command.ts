import type { CommandEnvelope } from '@/features/commands/command-builder'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { commandScopeForTenant } from './command-scope'
import { db } from './local-db'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

export async function queueCommand(
  envelope: CommandEnvelope,
  scopeOverride?: string
): Promise<void> {
  // Ticket 7: callers re-queuing an existing row (conflict resolution) pin the
  // row's own scope; stamping the ambient tenant would replay another
  // tenant's payload under the currently active tenant.
  const tenantSlug = scopeOverride ?? commandScopeForTenant(getCurrentTenantSlug())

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
