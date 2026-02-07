import type { CommandEnvelope } from '@/features/commands/command-builder'
import { db } from './local-db'
import { useSyncStore } from './sync-store'

function getCurrentTenantSlug(): string | null {
  if (typeof localStorage === 'undefined') {
    return null
  }
  return localStorage.getItem('edgecms:active-tenant')
}

/**
 * Add a command to the local Dexie command queue.
 *
 * Used when the app is offline or to ensure commands are persisted
 * before being sent to the server. The sync engine will pick up
 * pending commands and push them during the next sync cycle.
 *
 * @param envelope - The command envelope to queue
 * @returns Promise that resolves when the command is queued
 *
 * @example
 * ```typescript
 * import { queueCommand } from '@/features/sync/queue-command'
 * import { buildCreateEntryCommand } from '@/features/commands/command-builder'
 *
 * const command = buildCreateEntryCommand(
 *   'collection-id',
 *   { title: 'New Entry' },
 *   'new-entry'
 * )
 *
 * await queueCommand(command)
 * ```
 */
export async function queueCommand(envelope: CommandEnvelope): Promise<void> {
  const tenantSlug = getCurrentTenantSlug()

  try {
    await db.commandQueue.add({
      envelope: envelope as unknown as Record<string, unknown>,
      tenantSlug,
      status: 'pending',
      createdAt: new Date().toISOString(),
    })

    // Refresh pending count in the sync store
    const store = useSyncStore.getState()
    await store.refreshCounts()

    console.log('Command queued:', envelope.type)
  } catch (error) {
    console.error('Failed to queue command:', error)
    throw error
  }
}

/**
 * Queue multiple commands in a single transaction.
 *
 * Useful for batch operations or transactional commands that should
 * succeed or fail together.
 *
 * @param envelopes - Array of command envelopes to queue
 * @returns Promise that resolves when all commands are queued
 */
export async function queueCommands(envelopes: CommandEnvelope[]): Promise<void> {
  const tenantSlug = getCurrentTenantSlug()

  try {
    await db.transaction('rw', db.commandQueue, async () => {
      for (const envelope of envelopes) {
        await db.commandQueue.add({
          envelope: envelope as unknown as Record<string, unknown>,
          tenantSlug,
          status: 'pending',
          createdAt: new Date().toISOString(),
        })
      }
    })

    // Refresh pending count in the sync store
    const store = useSyncStore.getState()
    await store.refreshCounts()

    console.log(`Queued ${envelopes.length} commands`)
  } catch (error) {
    console.error('Failed to queue commands:', error)
    throw error
  }
}
