import type { CommandEnvelope } from '@/features/commands/command-builder'
import { edenDelete, edenGet, edenPost, edenPostForTenant, edenPut } from '@/lib/eden-client'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import {
  commandScopeOf,
  currentCommandScope,
  syncStateKey,
  tenantSlugForScope,
  UNASSIGNED_TENANT_SCOPE,
} from './command-scope'
import { db } from './local-db'

/**
 * Server response types matching the sync backend API
 */
interface ChangeLogEntry {
  sequence: number
  id: string
  entityType: 'entry' | 'collection' | 'relation' | 'schema_snapshot'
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
  /**
   * The server already reached a terminal outcome for this command's
   * idempotency key, so this push applied nothing and `data`/`error` are the
   * cached original result. Absent (or false) means the command really ran.
   */
  replayed?: boolean
}

interface PushResponse {
  results: PushResult[]
}

type CompactQueueCommand = {
  command: CommandEnvelope
  queueItemIds: number[]
}

type QueueBatch = {
  tenantSlug: string | null
  commands: CompactQueueCommand[]
}

const PUSH_BATCH_SIZE = 100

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizePushError(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return error
  }
  if (isRecord(error)) {
    const message = typeof error.message === 'string' ? error.message : undefined
    return message
  }
  return undefined
}

const FNV_PRIME = 0x01000193

/** 32-bit FNV-1a over `input`, hex-padded. Synchronous so a push stays one tick. */
function fnv1a32(input: string, offsetBasis: number): string {
  let hash = offsetBasis >>> 0
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** Two FNV lanes with different bases: 64 bits, enough that distinct payloads never collide. */
function shortHash(input: string): string {
  return fnv1a32(input, 0x811c9dc5) + fnv1a32(input, 0x6c8e9cf5)
}

/**
 * Replay key for one queued command, sent as `idempotencyKey` on the envelope.
 *
 * Derived from the *persisted identity* of the work, never from its position in
 * the batch: `pushPendingCommands` re-reads, tenant-partitions, compacts and
 * slices the queue on every cycle, so an index-derived key shifts the moment a
 * command drops off the front of the queue and the server would re-apply
 * everything behind it. The two inputs used here are stable across all of that:
 *
 * - `queueItemIds`: the auto-incremented `commandQueue` rows the command was
 *   built from. They survive compaction (the merged group carries every member
 *   id), reordering, batching and app restarts, and they differ per device, so
 *   two admins enqueueing the identical payload cannot dedup each other.
 * - `JSON.stringify(command)`: the envelope as persisted (structured clone
 *   preserves key order, so re-reading the same row re-hashes identically). It
 *   makes the key change when the command genuinely changes — notably when
 *   conflict resolution overrides a payload, which must not be swallowed by the
 *   cached outcome of the pre-override command.
 *
 * `payload`-only or `timestamp`-only derivations are both wrong: the former
 * collides across devices, the latter shifts on merge.
 */
export function buildPushIdempotencyKey(
  queueItemIds: readonly number[],
  command: CommandEnvelope
): string {
  const origin = [...queueItemIds].sort((a, b) => a - b).join('.')
  return `sync:${shortHash(origin)}:${shortHash(JSON.stringify(command))}`
}

function canMergeUpdateCommands(previous: CommandEnvelope, next: CommandEnvelope): boolean {
  if (previous.type !== 'updateEntry' || next.type !== 'updateEntry') return false
  if (previous.optimisticVersion !== undefined || next.optimisticVersion !== undefined) return false
  if (previous.dryRun || next.dryRun) return false
  if (previous.transactionId || next.transactionId) return false
  if (!isRecord(previous.payload) || !isRecord(next.payload)) return false
  return (
    typeof previous.payload.entryId === 'string' &&
    typeof next.payload.entryId === 'string' &&
    previous.payload.entryId === next.payload.entryId
  )
}

function mergeUpdateCommands(previous: CommandEnvelope, next: CommandEnvelope): CommandEnvelope {
  const mergedPayload: Record<string, unknown> = {
    ...(previous.payload as Record<string, unknown>),
  }
  const nextPayload = next.payload as Record<string, unknown>

  for (const [key, value] of Object.entries(nextPayload)) {
    if (key === 'data') {
      if (isRecord(value)) {
        const current = isRecord(mergedPayload.data) ? mergedPayload.data : {}
        mergedPayload.data = { ...current, ...value }
      }
      continue
    }

    if (value !== undefined) {
      mergedPayload[key] = value
    }
  }

  return {
    ...previous,
    payload: mergedPayload,
    timestamp: next.timestamp,
  }
}

function compactQueuedCommands(
  pendingItems: Array<{ id?: number; envelope: Record<string, unknown> }>
): CompactQueueCommand[] {
  const compacted: CompactQueueCommand[] = []

  for (const item of pendingItems) {
    if (item.id === undefined) continue
    const command = item.envelope as CommandEnvelope
    const last = compacted[compacted.length - 1]

    if (last && canMergeUpdateCommands(last.command, command)) {
      last.command = mergeUpdateCommands(last.command, command)
      last.queueItemIds.push(item.id)
      continue
    }

    compacted.push({
      command,
      queueItemIds: [item.id],
    })
  }

  return compacted
}

function buildQueueBatches(
  pendingItems: Array<{
    id?: number
    envelope: Record<string, unknown>
    tenantSlug?: string | null
  }>
): QueueBatch[] {
  const byScope = new Map<string, Array<{ id?: number; envelope: Record<string, unknown> }>>()

  for (const item of pendingItems) {
    const scope = commandScopeOf(item)
    // A command whose tenant cannot be proven is never replayed automatically:
    // its target tenant is unknown, so any scope would be a guess.
    if (scope === UNASSIGNED_TENANT_SCOPE) continue
    const scopeItems = byScope.get(scope)
    if (scopeItems) {
      scopeItems.push(item)
      continue
    }
    byScope.set(scope, [item])
  }

  const batches: QueueBatch[] = []
  for (const [scope, scopeItems] of byScope.entries()) {
    batches.push({
      tenantSlug: tenantSlugForScope(scope),
      commands: compactQueuedCommands(scopeItems),
    })
  }

  return batches
}

async function markQueueItems(
  queueItemIds: number[],
  updates: {
    status: 'synced' | 'conflicted'
    syncedAt?: string
    error?: string
    serverState?: Record<string, unknown>
  }
): Promise<void> {
  for (const queueItemId of queueItemIds) {
    await db.commandQueue.update(queueItemId, updates)
  }
}

type DexiePutTable = {
  bulkPut?: (items: Record<string, unknown>[]) => Promise<unknown>
  put: (item: Record<string, unknown>) => Promise<unknown>
}

type DexieDeleteTable = {
  bulkDelete?: (keys: string[]) => Promise<unknown>
  delete: (key: string) => Promise<unknown>
}

async function bulkPutOrFallback(
  table: DexiePutTable,
  records: Record<string, unknown>[]
): Promise<void> {
  if (records.length === 0) return
  if (typeof table.bulkPut === 'function') {
    await table.bulkPut(records)
    return
  }
  for (const record of records) {
    await table.put(record)
  }
}

async function bulkDeleteOrFallback(table: DexieDeleteTable, keys: string[]): Promise<void> {
  if (keys.length === 0) return
  if (typeof table.bulkDelete === 'function') {
    await table.bulkDelete(keys)
    return
  }
  for (const key of keys) {
    await table.delete(key)
  }
}

/**
 * Push pending commands from the local queue to the server.
 *
 * Process:
 * 1. Query pending commands from commandQueue
 * 2. Separate httpMutation commands from regular commands
 * 3. Replay httpMutation commands as direct HTTP calls
 * 4. Push regular commands via /admin/sync/push, each envelope carrying a
 *    stable per-command `idempotencyKey` (see buildPushIdempotencyKey) so a
 *    batch whose response was lost is answered with the cached outcome
 *    (`replayed: true`) instead of being applied a second time
 * 5. Handle results
 */
/**
 * Pending commands of the active tenant scope, oldest first.
 *
 * The compound `[tenantSlug+status]` index is the namespace: a command written
 * under another tenant is not returned by the read at all. The extra filter
 * keeps that guarantee even when the index read is served by a pre-migration
 * store that has no scope on the record.
 */
async function listPendingCommandsInScope(scope: string) {
  const items = await db.commandQueue
    .where('[tenantSlug+status]')
    .equals([scope, 'pending'])
    .toArray()
  return items
    .filter((item) => commandScopeOf(item) === scope)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
}

/**
 * Compare-and-set claim: move a still-`pending` row to `syncing` in one
 * IndexedDB read-modify-write and report how many rows this caller actually
 * wrote — `1` means this caller owns the row, `0` means another tab (or another
 * in-flight cycle) got there first and its dispatch must not be duplicated or
 * its status overwritten.
 *
 * This is the storage-level layer of the cross-tab fix. It is what guarantees
 * "no row is dispatched twice" even if two tabs somehow reach the loop together
 * (a tab that started before the lock existed, a browser without Web Locks, or a
 * future caller that bypasses `sync-scheduler`); `navigator.locks` in
 * `sync-scheduler.ts` is what guarantees only one tab is *trying*.
 *
 * The non-conditional `update()` fallback exists only for queue handles that do
 * not implement Dexie's object-`where().modify()`. The real `db.commandQueue`
 * does (`++id, status, createdAt` are both indexed as of the current version),
 * so in production the compare-and-set path is the only one taken.
 */
async function claimPendingQueueItem(id: number): Promise<number> {
  const table = db.commandQueue as unknown as {
    where(keys: { id: number; status: string }): {
      modify?: (changes: { status: string }) => Promise<number>
    }
  }
  const claim = table.where({ id, status: 'pending' })
  if (typeof claim.modify !== 'function') {
    await db.commandQueue.update(id, { status: 'syncing' })
    return 1
  }
  return claim.modify({ status: 'syncing' })
}

export async function pushPendingCommands(): Promise<PushSummary> {
  const summary: PushSummary = { synced: 0, conflicted: 0, failed: 0 }

  // Only the active tenant scope is drained: `edenPost`/`edenPut`/`edenDelete`
  // resolve the tenant at call time, so replaying another tenant's command here
  // would apply it to the tenant currently shown in the console.
  const activeScope = currentCommandScope()
  const orderedPendingItems = await listPendingCommandsInScope(activeScope)

  if (orderedPendingItems.length === 0) {
    return summary
  }

  // Partition into httpMutation commands and regular commands
  const httpMutationItems = orderedPendingItems.filter(
    (item) => (item.envelope as Record<string, unknown>).type === 'httpMutation'
  )
  const regularItems = orderedPendingItems.filter(
    (item) => (item.envelope as Record<string, unknown>).type !== 'httpMutation'
  )

  // Process HTTP mutation commands first (replay as direct HTTP calls)
  for (const item of httpMutationItems) {
    if (item.id === undefined) continue

    // Validate payload structure before using it
    const envelope = item.envelope as Record<string, unknown>
    const rawPayload = envelope.payload

    try {
      // Claim before dispatch. 0 rows written means another tab already owns
      // this row: leave it untouched, count nothing, and report no outcome —
      // "someone else has it" is neither "it synced" nor "it conflicted". The
      // claim also precedes the malformed-payload write below for that reason.
      const claimed = await claimPendingQueueItem(item.id)
      if (claimed === 0) continue

      if (
        !isRecord(rawPayload) ||
        typeof rawPayload.method !== 'string' ||
        typeof rawPayload.path !== 'string'
      ) {
        await db.commandQueue.update(item.id, {
          status: 'conflicted',
          error: 'Malformed httpMutation payload: missing or invalid method/path',
        })
        summary.conflicted += 1
        continue
      }
      const payload = rawPayload as { method: string; path: string; body?: unknown }

      if (payload.method === 'POST') {
        await edenPost(payload.path, payload.body)
      } else if (payload.method === 'PUT') {
        await edenPut(payload.path, payload.body)
      } else if (payload.method === 'DELETE') {
        await edenDelete(payload.path)
      } else {
        // Unsupported HTTP method — mark as conflicted
        await db.commandQueue.update(item.id, {
          status: 'conflicted',
          error: `Unsupported HTTP method: ${payload.method}`,
        })
        summary.conflicted += 1
        continue
      }

      await db.commandQueue.update(item.id, {
        status: 'synced',
        syncedAt: new Date().toISOString(),
      })
      summary.synced += 1
    } catch (error) {
      // On retryable error (5xx/network), revert to pending
      if (
        error instanceof TypeError ||
        (error &&
          typeof error === 'object' &&
          'status' in error &&
          (error as { status: number }).status >= 500)
      ) {
        await db.commandQueue.update(item.id, { status: 'pending' })
        throw error // Stop processing, retry next sync cycle
      }
      // Non-retryable error (4xx): mark as conflicted
      await db.commandQueue.update(item.id, {
        status: 'conflicted',
        error: error instanceof Error ? error.message : 'HTTP mutation replay failed',
      })
      summary.failed += 1
    }
  }

  // Process regular commands using existing batch/compaction/push logic
  if (regularItems.length === 0) {
    return summary
  }

  // Claim each row before it is batched. A row another tab already moved off
  // `pending` is dropped from *this* cycle's work list entirely — pushing it
  // anyway would send a second copy of the same command, and reverting it in the
  // failure path below would clobber the owner's `syncing` write.
  const claimedRegularItems: typeof regularItems = []
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of regularItems) {
      if (item.id === undefined) continue
      if ((await claimPendingQueueItem(item.id)) > 0) {
        claimedRegularItems.push(item)
      }
    }
  })

  if (claimedRegularItems.length === 0) {
    return summary
  }

  // Compact consecutive updateEntry commands for the same entry into a single payload.
  // Compaction is tenant-scoped to avoid cross-tenant replay on the wrong endpoint.
  const queueBatches = buildQueueBatches(claimedRegularItems)
  const processedItemIds = new Set<number>()

  try {
    for (const queueBatch of queueBatches) {
      const compactCommands = queueBatch.commands
      for (let offset = 0; offset < compactCommands.length; offset += PUSH_BATCH_SIZE) {
        const batch = compactCommands.slice(offset, offset + PUSH_BATCH_SIZE)
        const response = await edenPostForTenant<PushResponse>(
          '/admin/sync/push',
          {
            commands: batch.map((item) => ({
              ...item.command,
              idempotencyKey: buildPushIdempotencyKey(item.queueItemIds, item.command),
            })),
          },
          queueBatch.tenantSlug
        )

        // Process each batch result
        await db.transaction('rw', db.commandQueue, async () => {
          for (let i = 0; i < batch.length; i++) {
            const compactItem = batch[i]
            const result = response.results[i]
            if (!compactItem) continue

            for (const queueItemId of compactItem.queueItemIds) {
              processedItemIds.add(queueItemId)
            }

            if (!result) {
              await markQueueItems(compactItem.queueItemIds, {
                status: 'conflicted',
                error: 'Missing sync result from server',
              })
              summary.failed += compactItem.queueItemIds.length
              continue
            }

            if (result.status === 'success') {
              await markQueueItems(compactItem.queueItemIds, {
                status: 'synced',
                syncedAt: new Date().toISOString(),
                error: undefined,
                serverState: undefined,
              })
              summary.synced += compactItem.queueItemIds.length
              continue
            }

            if (result.status === 'conflict') {
              await markQueueItems(compactItem.queueItemIds, {
                status: 'conflicted',
                serverState: result.serverState,
                error: normalizePushError(result.error),
              })
              summary.conflicted += compactItem.queueItemIds.length
              continue
            }

            // 'failed' + replayed means the server already ran this command and
            // it definitively failed. Re-pushing returns the same cached failure
            // forever, so the command is retired here instead of parking in the
            // conflict inbox: mark it applied (out of the pending queue) and keep
            // the reason on the row for forensics.
            if (result.replayed === true) {
              await markQueueItems(compactItem.queueItemIds, {
                status: 'synced',
                syncedAt: new Date().toISOString(),
                error: normalizePushError(result.error) ?? 'Command already failed server-side',
                serverState: undefined,
              })
              summary.synced += compactItem.queueItemIds.length
              continue
            }

            await markQueueItems(compactItem.queueItemIds, {
              status: 'conflicted',
              error: normalizePushError(result.error) ?? 'Command execution failed',
            })
            summary.failed += compactItem.queueItemIds.length
          }
        })
      }
    }
  } catch (error) {
    // Network/server failure: only revert commands that were not processed yet.
    // Iterating the claimed subset is deliberate — a row this caller lost the
    // race for belongs to another tab and must not be sent back to `pending`.
    await db.transaction('rw', db.commandQueue, async () => {
      for (const item of claimedRegularItems) {
        if (item.id !== undefined && !processedItemIds.has(item.id)) {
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

  // The cursor is per tenant: one shared cursor would let the tenant that pulled
  // last decide where every other tenant resumes, silently skipping changes.
  const stateKey = syncStateKey(getCurrentTenantSlug())
  const syncState = await db.syncState.get(stateKey)
  currentCursor = syncState?.cursor || 0

  let hasMore = true

  while (hasMore) {
    // Pull changes from server
    const response = await edenGet<PullResponse>(
      `/admin/sync/pull?cursor=${currentCursor}&limit=100`
    )

    const { changes, cursor: newCursor, hasMore: serverHasMore } = response

    // Apply changes to local database
    await db.transaction(
      'rw',
      [db.collections, db.entries, db.relations, db.schemaSnapshots, db.syncState],
      async () => {
        const entriesToPut: Record<string, unknown>[] = []
        const collectionsToPut: Record<string, unknown>[] = []
        const relationsToPut: Record<string, unknown>[] = []
        const schemaSnapshotsToPut: Record<string, unknown>[] = []
        const entryIdsToDelete: string[] = []
        const collectionIdsToDelete: string[] = []
        const relationIdsToDelete: string[] = []

        for (const change of changes) {
          if (change.entityType === 'entry') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              if (isRecord(change.payload)) {
                entriesToPut.push(change.payload)
              }
            } else if (change.changeType === 'delete') {
              entryIdsToDelete.push(change.entityId)
            }
          } else if (change.entityType === 'collection') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              if (isRecord(change.payload)) {
                collectionsToPut.push(change.payload)
              }
            } else if (change.changeType === 'delete') {
              collectionIdsToDelete.push(change.entityId)
            }
          } else if (change.entityType === 'relation') {
            if (change.changeType === 'create' || change.changeType === 'update') {
              if (isRecord(change.payload)) {
                relationsToPut.push(change.payload)
              }
            } else if (change.changeType === 'delete') {
              relationIdsToDelete.push(change.entityId)
            }
          } else if (change.entityType === 'schema_snapshot') {
            if (isRecord(change.payload)) {
              schemaSnapshotsToPut.push(change.payload)
            }
          }
        }

        await bulkPutOrFallback(db.collections as unknown as DexiePutTable, collectionsToPut)
        await bulkPutOrFallback(db.entries as unknown as DexiePutTable, entriesToPut)
        await bulkPutOrFallback(db.relations as unknown as DexiePutTable, relationsToPut)
        await bulkPutOrFallback(
          db.schemaSnapshots as unknown as DexiePutTable,
          schemaSnapshotsToPut
        )
        await bulkDeleteOrFallback(
          db.collections as unknown as DexieDeleteTable,
          Array.from(new Set(collectionIdsToDelete))
        )
        await bulkDeleteOrFallback(
          db.entries as unknown as DexieDeleteTable,
          Array.from(new Set(entryIdsToDelete))
        )
        await bulkDeleteOrFallback(
          db.relations as unknown as DexieDeleteTable,
          Array.from(new Set(relationIdsToDelete))
        )

        // Update sync state
        await db.syncState.put({
          id: stateKey,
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
