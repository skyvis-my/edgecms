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
 * Per-request ceiling on every outgoing sync call (httpMutation replays,
 * /admin/sync/push, /admin/sync/pull). `@/lib/eden-client` exposes no timeout
 * or signal, so without this a fetch that never returns keeps
 * `pushPendingCommands` pending forever — and `sync-scheduler.ts` holds the
 * shared Web Lock for as long as the drain's promise is unsettled, wedging
 * every other tab for the lifetime of the document (E1).
 *
 * The rejection detaches the caller from the orphaned request: every queue
 * write lives in code that `await`s this promise, so once the guard fires
 * nothing in this cycle can touch the row (it is reverted to `pending`), and
 * the abandoned fetch resolving later has no continuation. A request that in
 * fact did complete server-side is covered by the idempotency key: the retry
 * replays the cached outcome instead of applying twice.
 */
export const MUTATION_REQUEST_TIMEOUT_MS = 30_000

/**
 * A `syncing` row whose `claimedAt` is older than this is an abandoned claim
 * (E1) and is reclaimed to `pending` at the start of the next drain.
 *
 * Arithmetic, from the real cadence rather than copied from the server:
 * - the scheduler drains every `DEFAULT_SYNC_INTERVAL` = 30 s
 *   (`sync-scheduler.ts`); SSE-triggered drains serialize behind the same Web
 *   Lock, so 30 s is the effective cycle period;
 * - every dispatch inside one cycle is now capped at
 *   `MUTATION_REQUEST_TIMEOUT_MS` = 30 s, and a network-class failure aborts
 *   the whole cycle and reverts unprocessed rows, so a live owner's hold on
 *   one httpMutation row is ~1 request + storage writes (< 1 min); a regular
 *   row can wait behind the batches ahead of it, which at the batch size of
 *   100 commands only matters for queues in the thousands;
 * - 5 min = 10 drain periods = 10 request timeouts: a crashed/killed tab's
 *   rows (the Web Lock is released by the browser when the holder dies, so
 *   the next tab's very next tick sees them) are recovered within ten ticks,
 *   while a live cycle would need ~10 serial 30-s hung-but-eventually-
 *   succeeding dispatches to be caught by the sweeper mid-flight — and even
 *   then the regular path is protected end-to-end by its stable idempotency
 *   key (a re-push is answered with the cached outcome, not a re-apply).
 *
 * It coincides with the server's `COMMAND_IDEMPOTENCY_STALE_LEASE_MS`
 * (5 min), but that is a cross-check, not the reason: the server lease only
 * bounds same-key re-pushes server-side and never frees a client-plane row.
 */
export const STALE_CLAIM_MAX_AGE_MS = 5 * 60_000

/**
 * E5: how many consecutive cycles a `CONCURRENT_REQUEST` answer may re-queue
 * a command before it is treated as a real conflict. At the 30 s drain
 * cadence, 10 attempts span >= the server's 5-minute stale-lease window
 * (`commands.repository.ts` `COMMAND_IDEMPOTENCY_STALE_LEASE_MS`), so the
 * client retries for exactly as long as the original holder can still settle
 * the key, then stops looping and shows the operator a conflict.
 */
export const MAX_CONCURRENT_REQUEST_RETRIES = 10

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

/** The stable machine code of a push result error (`error.code`), when present. */
function pushErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

/**
 * Thrown by `withRequestTimeout` when an outgoing request exceeds
 * `MUTATION_REQUEST_TIMEOUT_MS`. Treated as retryable everywhere it is caught:
 * the request may or may not have reached the server, which is exactly the
 * case the idempotency keys are built for.
 */
export class SyncRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Sync request timed out (${operation}) after ${timeoutMs}ms`)
    this.name = 'SyncRequestTimeoutError'
  }
}

/**
 * Run `operation` with a hard wall-clock cap. The losing branch of the race
 * gets a no-op rejection handler so an abandoned fetch cannot surface as an
 * unhandled rejection after the cycle has already moved on.
 */
function withRequestTimeout<T>(operation: () => Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SyncRequestTimeoutError(label, MUTATION_REQUEST_TIMEOUT_MS)), MUTATION_REQUEST_TIMEOUT_MS)
  })
  const work = operation()
  work.catch(() => undefined)
  return Promise.race([work, guard]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  }) as Promise<T>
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
    status: 'synced' | 'conflicted' | 'pending'
    syncedAt?: string
    error?: string
    serverState?: Record<string, unknown>
    concurrentRetries?: number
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
 * 1. Reclaim `syncing` rows whose claim stamp is older than
 *    `STALE_CLAIM_MAX_AGE_MS` back to `pending` (E1 recovery sweep)
 * 2. Query pending commands from commandQueue
 * 3. Walk the id-ordered queue once, replaying regular runs and individual
 *    httpMutation rows in queue order (E3) — an edit followed by an offline
 *    delete must send DELETE after UPDATE, not before it
 * 4. Replay httpMutation commands as direct HTTP calls, and regular runs via
 *    /admin/sync/push, each envelope carrying a stable per-command
 *    `idempotencyKey` (see buildPushIdempotencyKey) so a batch whose response
 *    was lost is answered with the cached outcome (`replayed: true`) instead
 *    of being applied a second time
 * 5. Handle results: `failed` + `replayed` is a definitive server failure and
 *    goes to `conflicted` (E2); `CONCURRENT_REQUEST` is transient and re-queues
 *    to `pending` with a bounded retry budget (E5)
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
 * The claim also stamps `claimedAt` (E1). `updatedAt` does not exist on
 * `CommandQueueItem` and `createdAt` records the enqueue time, not the claim
 * time, so no existing column can carry the staleness signal; `claimedAt` is a
 * plain unindexed property, which Dexie stores without a schema version bump.
 * A row whose `claimedAt` is absent was claimed by a build predating the field
 * and is therefore never reclaimed — age unknowable must not override the
 * anti-clobber rule (`sync-queue-claim.test.ts:220`).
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
  const claimTime = new Date().toISOString()
  const table = db.commandQueue as unknown as {
    where(keys: { id: number; status: string }): {
      modify?: (changes: Record<string, unknown>) => Promise<number>
    }
  }
  const claim = table.where({ id, status: 'pending' })
  if (typeof claim.modify !== 'function') {
    await db.commandQueue.update(id, { status: 'syncing', claimedAt: claimTime })
    return 1
  }
  return claim.modify({ status: 'syncing', claimedAt: claimTime })
}

/**
 * E1: return claims abandoned by a dead cycle to `pending` so the same drain
 * can replay them.
 *
 * Only rows with a *provable* claim age past `STALE_CLAIM_MAX_AGE_MS` are
 * touched; fresh claims and unstampable claims stay exactly where they are
 * (see `claimPendingQueueItem` for why). The sweeper runs at drain start,
 * inside the Web Lock held by `sync-scheduler`, so the common case has no
 * concurrent claimer at all; the re-check of `status`/`claimedAt` from the row
 * object plus the enclosing transaction cover the no-Web-Locks fallback tab,
 * where the only remaining exposure is a sub-millisecond read-write window.
 */
async function reclaimAbandonedClaims(scope: string): Promise<void> {
  const candidates = await db.commandQueue
    .where('[tenantSlug+status]')
    .equals([scope, 'syncing'])
    .toArray()
  if (candidates.length === 0) return

  const cutoff = Date.now() - STALE_CLAIM_MAX_AGE_MS
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of candidates) {
      if (item.id === undefined) continue
      // Keep the namespace guarantee: never act on a foreign scope, even when
      // the index read was served by a pre-migration store.
      if (commandScopeOf(item) !== scope) continue
      const claimedMs = item.claimedAt ? Date.parse(item.claimedAt) : NaN
      if (!Number.isFinite(claimedMs) || claimedMs > cutoff) continue
      await db.commandQueue.update(item.id, { status: 'pending' })
    }
  })
}

type PendingQueueItem = Awaited<ReturnType<typeof listPendingCommandsInScope>>[number]

/**
 * One unit of ordered replay: either a single `httpMutation` row (replayed as a
 * direct HTTP call) or a maximal run of consecutive regular commands (pushed as
 * one batch). E3: building the segments by walking the id-ordered list —
 * instead of partitioning into "all http first, then all regular" — is what
 * makes an edit-then-offline-delete sequence replay as UPDATE, DELETE, UPDATE
 * rather than DELETE, UPDATE.
 */
type ReplaySegment =
  | { kind: 'httpMutation'; item: PendingQueueItem }
  | { kind: 'regular'; items: PendingQueueItem[] }

function splitReplaySegments(items: PendingQueueItem[]): ReplaySegment[] {
  const segments: ReplaySegment[] = []
  let regularRun: PendingQueueItem[] = []

  const flushRegularRun = () => {
    if (regularRun.length === 0) return
    segments.push({ kind: 'regular', items: regularRun })
    regularRun = []
  }

  for (const item of items) {
    if ((item.envelope as Record<string, unknown>).type === 'httpMutation') {
      flushRegularRun()
      segments.push({ kind: 'httpMutation', item })
    } else {
      regularRun.push(item)
    }
  }
  flushRegularRun()

  return segments
}

/**
 * Replay one queued direct-HTTP mutation, with the claim, timeout and error
 * classification kept identical to the pre-E3 behaviour. Throws only on
 * retryable failures (network/5xx/timeout) after reverting this row to
 * `pending`, so the caller aborts the ordered pass and everything behind it
 * waits for the next cycle.
 */
async function replayHttpMutationItem(item: PendingQueueItem, summary: PushSummary): Promise<void> {
  if (item.id === undefined) return

  // Validate payload structure before using it
  const envelope = item.envelope as Record<string, unknown>
  const rawPayload = envelope.payload

  try {
    // Claim before dispatch. 0 rows written means another tab already owns
    // this row: leave it untouched, count nothing, and report no outcome —
    // "someone else has it" is neither "it synced" nor "it conflicted". The
    // claim also precedes the malformed-payload write below for that reason.
    const claimed = await claimPendingQueueItem(item.id)
    if (claimed === 0) return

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
      return
    }
    const payload = rawPayload as { method: string; path: string; body?: unknown }

    // E4 (known gap, NOT fixed here): a blind offline PUT/DELETE carries no
    // optimisticVersion/If-Match, so it can overwrite a newer server row
    // changed by another user while this device was offline. The COMMAND path
    // is protected (entry-form.tsx always sends the version; the server maps
    // VERSION_CONFLICT into a conflict with serverState). Closing this needs
    // every `useOfflineMutation` descriptor to capture the base version at
    // enqueue time and the replay to send it — a cross-feature change outside
    // the scope of the queue. Left visible on purpose: do not silently widen
    // this replay's blast radius without that versioning ticket.
    if (payload.method === 'POST') {
      await withRequestTimeout(() => edenPost(payload.path, payload.body), `POST ${payload.path}`)
    } else if (payload.method === 'PUT') {
      await withRequestTimeout(() => edenPut(payload.path, payload.body), `PUT ${payload.path}`)
    } else if (payload.method === 'DELETE') {
      await withRequestTimeout(() => edenDelete(payload.path), `DELETE ${payload.path}`)
    } else {
      // Unsupported HTTP method — mark as conflicted
      await db.commandQueue.update(item.id, {
        status: 'conflicted',
        error: `Unsupported HTTP method: ${payload.method}`,
      })
      summary.conflicted += 1
      return
    }

    await db.commandQueue.update(item.id, {
      status: 'synced',
      syncedAt: new Date().toISOString(),
    })
    summary.synced += 1
  } catch (error) {
    // On retryable error (5xx/network/timeout), revert to pending. A timeout
    // may or may not have reached the server; this replay has no idempotency
    // key of its own, which is the same accepted tradeoff as a mid-flight tab
    // crash (convergent for PUT/DELETE; POST can duplicate — unchanged risk).
    if (
      error instanceof TypeError ||
      error instanceof SyncRequestTimeoutError ||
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

/**
 * Claim, batch, push and classify one maximal run of regular commands. Same
 * semantics as the previous whole-queue regular phase, scoped to the segment
 * so a later httpMutation is not overtaken (E3).
 */
async function pushRegularSegment(items: PendingQueueItem[], summary: PushSummary): Promise<void> {
  if (items.length === 0) return

  // Claim each row before it is batched. A row another tab already moved off
  // `pending` is dropped from *this* cycle's work list entirely — pushing it
  // anyway would send a second copy of the same command, and reverting it in
  // the failure path below would clobber the owner's `syncing` write.
  const claimedRegularItems: PendingQueueItem[] = []
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of items) {
      if (item.id === undefined) continue
      if ((await claimPendingQueueItem(item.id)) > 0) {
        claimedRegularItems.push(item)
      }
    }
  })

  if (claimedRegularItems.length === 0) return

  // Compact consecutive updateEntry commands for the same entry into a single payload.
  // Compaction is tenant-scoped to avoid cross-tenant replay on the wrong endpoint.
  const queueBatches = buildQueueBatches(claimedRegularItems)
  const processedItemIds = new Set<number>()
  // E5: the CONCURRENT_REQUEST retry budget lives on the row, keyed by queue
  // id so it survives compaction (a merged group takes the max of its members).
  const attemptsById = new Map<number, number>()
  for (const item of claimedRegularItems) {
    if (item.id !== undefined) attemptsById.set(item.id, item.concurrentRetries ?? 0)
  }

  try {
    for (const queueBatch of queueBatches) {
      const compactCommands = queueBatch.commands
      for (let offset = 0; offset < compactCommands.length; offset += PUSH_BATCH_SIZE) {
        const batch = compactCommands.slice(offset, offset + PUSH_BATCH_SIZE)
        const response = await withRequestTimeout(
          () =>
            edenPostForTenant<PushResponse>(
              '/admin/sync/push',
              {
                commands: batch.map((item) => ({
                  ...item.command,
                  idempotencyKey: buildPushIdempotencyKey(item.queueItemIds, item.command),
                })),
              },
              queueBatch.tenantSlug
            ),
          'POST /admin/sync/push'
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
                concurrentRetries: undefined,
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

            // E5: `CONCURRENT_REQUEST` is deliberately answered with
            // `replayed` UNSET by the server (sync.service.ts isCachedOutcome)
            // because the outcome is genuinely unknown while the original
            // request holds the key. Treating it as terminal here would park
            // the row in the conflict inbox, and conflict resolution changes
            // the payload — hence the idempotency key — so a completion of the
            // original execution becomes a DOUBLE APPLY. Return the row to
            // `pending` (surfaced as retrying in the badge, not conflicted)
            // with a bounded budget so a permanently-wedged server key cannot
            // loop forever. The re-queue keeps the envelope intact, so the
            // next cycle re-sends the SAME key: safe against the original
            // request settling in between.
            if (pushErrorCode(result.error) === 'CONCURRENT_REQUEST') {
              const attempts =
                Math.max(
                  0,
                  ...compactItem.queueItemIds.map((id) => (attemptsById.get(id) ?? 0) + 1)
                )
              if (attempts > MAX_CONCURRENT_REQUEST_RETRIES) {
                await markQueueItems(compactItem.queueItemIds, {
                  status: 'conflicted',
                  concurrentRetries: attempts,
                  error:
                    `Server reported a concurrent execution still unresolved after ` +
                    `${MAX_CONCURRENT_REQUEST_RETRIES} retries; resolve manually`,
                })
                summary.failed += compactItem.queueItemIds.length
              } else {
                await markQueueItems(compactItem.queueItemIds, {
                  status: 'pending',
                  concurrentRetries: attempts,
                  error: `Server is still resolving this command (retry ${attempts}/${MAX_CONCURRENT_REQUEST_RETRIES})`,
                })
              }
              continue
            }

            // 'failed' + replayed means the server already ran this command and
            // it definitively failed. Re-pushing can never change the cached
            // verdict, so the command is retired out of the auto-replay loop —
            // but RESTATED for E2: retiring it as `synced` was a lie. The row
            // left the queue with an error attached that no UI reads, so a
            // definitively-failed command was indistinguishable from an
            // applied one. `conflicted` is the terminal-and-visible bucket this
            // file already uses for every other outcome that needs an operator
            // (missing result, malformed payload, 4xx replays, non-replayed
            // failures), the conflicts page lists it, and it is still terminal
            // for the loop because only `pending` rows are auto-replayed.
            if (result.replayed === true) {
              await markQueueItems(compactItem.queueItemIds, {
                status: 'conflicted',
                error: normalizePushError(result.error) ?? 'Command already failed server-side',
                serverState: undefined,
              })
              summary.conflicted += compactItem.queueItemIds.length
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
}

export async function pushPendingCommands(): Promise<PushSummary> {
  const summary: PushSummary = { synced: 0, conflicted: 0, failed: 0 }

  // Only the active tenant scope is drained: `edenPost`/`edenPut`/`edenDelete`
  // resolve the tenant at call time, so replaying another tenant's command here
  // would apply it to the tenant currently shown in the console.
  const activeScope = currentCommandScope()

  // E1 first: rows a dead cycle left in `syncing` become pending again before
  // the read below, so a crash between claim and dispatch costs at most one
  // drain period instead of the row's life.
  await reclaimAbandonedClaims(activeScope)

  const orderedPendingItems = await listPendingCommandsInScope(activeScope)

  if (orderedPendingItems.length === 0) {
    return summary
  }

  // E3: one pass over the id-ordered queue. Regular runs and individual
  // httpMutation rows are replayed strictly in queue order; a retryable
  // failure throws out of the pass with everything behind it still `pending`.
  for (const segment of splitReplaySegments(orderedPendingItems)) {
    if (segment.kind === 'httpMutation') {
      await replayHttpMutationItem(segment.item, summary)
    } else {
      await pushRegularSegment(segment.items, summary)
    }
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
    // Pull changes from server. The timeout applies here too (E1): `sync()`
    // runs push-then-pull inside the scheduler's Web Lock, so a hung pull
    // wedges every other tab's drain exactly like a hung push — even though it
    // mutates nothing itself.
    const response = await withRequestTimeout(
      () => edenGet<PullResponse>(`/admin/sync/pull?cursor=${currentCursor}&limit=100`),
      'GET /admin/sync/pull'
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
