import type { CommandEnvelope } from '@/features/commands/command-builder'
import { edenGet, edenPost } from '@/lib/eden-client'
import { db } from './local-db'

/**
 * Server response types matching the sync backend API
 */
interface ChangeLogEntry {
  sequence: number
  id: string
  entityType: 'entry' | 'collection' | 'relation'
  entityId: string
  commandId: string
  changeType: 'create' | 'update' | 'delete'
  payload: Record<string, unknown>
  timestamp: string
}

interface PullResponse {
  changes: ChangeLogEntry[]
  cursor: number
  hasMore: boolean
}

interface PushResult {
  index: number
  status: 'success' | 'conflict' | 'failed'
  data?: Record<string, unknown>
  serverState?: {
    entry: Record<string, unknown>
    version: number
    conflictingFields: string[]
  }
  error?: { code: string; message: string } | string
}

interface PushResponse {
  results: PushResult[]
}

/**
 * Summary returned after push operation
 */
export interface PushSummary {
  synced: number
  conflicted: number
  failed: number
}

/**
 * Summary returned after pull operation
 */
export interface PullSummary {
  changesApplied: number
  newCursor: number
}

/**
 * Combined summary from full sync
 */
export interface SyncSummary {
  push: PushSummary
  pull: PullSummary
}

/**
 * Push pending commands from the local queue to the server.
 *
 * Process:
 * 1. Query pending commands from commandQueue
 * 2. Update status to 'syncing'
 * 3. POST to /admin/sync/push
 * 4. Handle results:
 *    - success → mark as 'synced'
 *    - conflict → mark as 'conflicted', store serverState
 *    - failed → revert to 'pending' with retry limit
 */
export async function pushPendingCommands(): Promise<PushSummary> {
  const summary: PushSummary = { synced: 0, conflicted: 0, failed: 0 }

  // Get all pending commands
  const pendingItems = await db.commandQueue.where('status').equals('pending').toArray()

  if (pendingItems.length === 0) {
    return summary
  }

  // Mark as syncing
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of pendingItems) {
      if (item.id !== undefined) {
        await db.commandQueue.update(item.id, { status: 'syncing' })
      }
    }
  })

  // Extract envelopes for the push request
  const commands = pendingItems.map((item) => item.envelope as CommandEnvelope)

  try {
    // Push to server
    const response = await edenPost<PushResponse>('/admin/sync/push', {
      commands,
    })

    const results = response.results

    // Process each result
    await db.transaction('rw', db.commandQueue, async () => {
      for (let i = 0; i < results.length; i++) {
        const result = results[i]
        const item = pendingItems[i]
        if (!item.id) continue

        if (result.status === 'success') {
          // Mark as synced
          await db.commandQueue.update(item.id, {
            status: 'synced',
            syncedAt: new Date().toISOString(),
            error: undefined,
          })
          summary.synced++
        } else if (result.status === 'conflict') {
          // Mark as conflicted and store server state
          await db.commandQueue.update(item.id, {
            status: 'conflicted',
            serverState: result.serverState,
            error:
              typeof result.error === 'string'
                ? result.error
                : (result.error?.message ?? 'Version conflict'),
          })
          summary.conflicted++
        } else if (result.status === 'failed') {
          // For now, mark as conflicted to allow manual resolution
          // TODO: Implement retry logic with backoff
          await db.commandQueue.update(item.id, {
            status: 'conflicted',
            error:
              typeof result.error === 'string'
                ? result.error
                : (result.error?.message ?? 'Command execution failed'),
          })
          summary.failed++
        }
      }
    })
  } catch (error) {
    // Network error or server error — revert all to pending
    await db.transaction('rw', db.commandQueue, async () => {
      for (const item of pendingItems) {
        if (item.id !== undefined) {
          await db.commandQueue.update(item.id, { status: 'pending' })
        }
      }
    })
    throw error
  }

  return summary
}

/**
 * Pull changes from the server and apply them to local Dexie tables.
 *
 * Process:
 * 1. Get current cursor from syncState
 * 2. GET /admin/sync/pull?cursor=X&limit=100
 * 3. Apply each change to appropriate table
 * 4. Update syncState with new cursor
 * 5. If hasMore, recursively pull again
 */
export async function pullChanges(): Promise<PullSummary> {
  let totalChanges = 0
  let currentCursor = 0

  // Get current sync state
  const syncState = await db.syncState.get('global')
  currentCursor = syncState?.cursor || 0

  let hasMore = true

  while (hasMore) {
    // Pull changes from server
    const response = await edenGet<PullResponse>(`/admin/sync/pull?cursor=${currentCursor}&limit=100`)

    const { changes, cursor: newCursor, hasMore: serverHasMore } = response

    // Apply changes to local database
    await db.transaction(
      'rw',
      [db.collections, db.entries, db.relations, db.syncState],
      async () => {
        for (const change of changes) {
          if (change.entityType === 'entry') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              await db.entries.put(change.payload as never)
            } else if (change.changeType === 'delete') {
              await db.entries.delete(change.entityId)
            }
          } else if (change.entityType === 'collection') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              await db.collections.put(change.payload as never)
            } else if (change.changeType === 'delete') {
              await db.collections.delete(change.entityId)
            }
          } else if (change.entityType === 'relation') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              await db.relations.put(change.payload as never)
            } else if (change.changeType === 'delete') {
              await db.relations.delete(change.entityId)
            }
          }
        }

        // Update sync state
        await db.syncState.put({
          id: 'global',
          cursor: newCursor,
          lastSyncAt: new Date().toISOString(),
          status: 'idle',
        })
      }
    )

    totalChanges += changes.length
    currentCursor = newCursor
    hasMore = serverHasMore
  }

  return {
    changesApplied: totalChanges,
    newCursor: currentCursor,
  }
}

/**
 * Perform a full bidirectional sync: push then pull.
 *
 * This is the main entry point for sync operations.
 */
export async function sync(): Promise<SyncSummary> {
  // Push-before-pull strategy
  const pushSummary = await pushPendingCommands()
  const pullSummary = await pullChanges()

  return {
    push: pushSummary,
    pull: pullSummary,
  }
}
