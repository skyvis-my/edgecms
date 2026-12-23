import type { CommandEnvelope } from '@/features/commands/command-builder'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { getSessionIfNeeded, refreshSessionAfterLogin } from '@/lib/auth-client'
import { commandScopeForTenant } from './command-scope'
import { db } from './local-db'
import { useSyncStore } from './sync-store'
import { logger } from '@/lib/logger'

/**
 * R34 P2-5: current session user id for queue ownership stamps. Undefined
 * when signed out / session unavailable (stamped rows are owner-checked
 * at drain time; legacy unstamped rows remain drainable).
 */
export async function resolveCurrentQueueOwnerId(options?: {
  forceRefresh?: boolean
}): Promise<string | undefined> {
  try {
    // R36 D: drain-time owner checks force-refresh so a stale in-memory
    // session cache (previous user in this tab) cannot mis-scope the drain;
    // enqueue-time resolution keeps the cached fast path.
    const session = options?.forceRefresh
      ? await refreshSessionAfterLogin()
      : await getSessionIfNeeded()
    const userId = (session?.data?.user as { id?: unknown } | undefined)?.id
    return typeof userId === 'string' && userId.length > 0 ? userId : undefined
  } catch {
    return undefined
  }
}

export async function queueCommand(
  envelope: CommandEnvelope,
  scopeOverride?: string,
  // R35 P2-11: owner captured at mutation start by callers.
  ownerUserId?: string
): Promise<void> {
  // Ticket 7: callers re-queuing an existing row (conflict resolution) pin the
  // row's own scope; stamping the ambient tenant would replay another
  // tenant's payload under the currently active tenant.
  const tenantSlug = scopeOverride ?? commandScopeForTenant(getCurrentTenantSlug())

  try {
    await db.commandQueue.add({
      envelope: envelope as unknown as Record<string, unknown>,
      tenantSlug,
      ownerUserId: ownerUserId ?? (await resolveCurrentQueueOwnerId()),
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
