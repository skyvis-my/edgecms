import type { CommandEnvelope } from '@/features/commands/command-builder'
import {
  edenDeleteForTenant,
  edenGet,
  edenPostForTenant,
  edenPutForTenant,
} from '@/lib/eden-client'
import { db, type CommandQueueItem } from './local-db'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import {
  commandScopeOf,
  currentCommandScope,
  syncStateKey,
  tenantSlugForScope,
  UNASSIGNED_TENANT_SCOPE,
} from './command-scope'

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
   * Ticket 40 (MAIN E2): the server already reached a terminal outcome for
   * this command's idempotency key, so this push applied nothing and
   * `data`/`error` are the cached original result. Absent (or false) means
   * the command really ran. Never set for `CONCURRENT_REQUEST`.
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
 * Ticket 40 (MAIN E1): per-request ceiling on every outgoing sync call
 * (httpMutation replays, /admin/sync/push, /admin/sync/pull). The
 * `*ForTenant` wrappers expose no `signal`, so the guard races the promise:
 * once it fires nothing in this cycle can touch the row (the row is
 * reverted to `pending`), and a request that did complete server-side is
 * covered by the per-command idempotency key on the next drain. The losing
 * branch gets a no-op rejection handler so the abandoned fetch cannot
 * surface as an unhandled rejection.
 */
export const MUTATION_REQUEST_TIMEOUT_MS = 30_000

/**
 * Ticket 40 (MAIN E5): how many consecutive cycles a `CONCURRENT_REQUEST`
 * answer may re-queue a command before it becomes a real conflict. At the
 * 30 s drain cadence, 10 attempts span the server's 5-minute stale lease,
 * so the client retries exactly as long as the original holder can still
 * settle the key, then stops looping and shows the operator a conflict.
 */
export const MAX_CONCURRENT_REQUEST_RETRIES = 10

/** Thrown by `withRequestTimeout`; retryable everywhere it is caught. */
export class SyncRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Sync request timed out (${operation}) after ${timeoutMs}ms`)
    this.name = 'SyncRequestTimeoutError'
  }
}

function withRequestTimeout<T>(operation: () => Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new SyncRequestTimeoutError(label, MUTATION_REQUEST_TIMEOUT_MS)),
      MUTATION_REQUEST_TIMEOUT_MS
    )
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
 * Ticket 40 (MAIN E2): replay key for one queued command, sent as
 * `idempotencyKey` on the envelope.
 *
 * Derived from the *persisted identity* of the work, never from its position
 * in the batch: the queue is re-read, tenant-partitioned, compacted and
 * sliced on every cycle, so an index-derived key shifts the moment a command
 * drops off the front of the queue and the server would re-apply everything
 * behind it. The two inputs used here are stable across all of that:
 *
 * - `queueItemIds`: the auto-incremented `commandQueue` rows the command was
 *   built from. They survive compaction (the merged group carries every
 *   member id), reordering, batching and app restarts, and they differ per
 *   device, so two admins enqueueing the identical payload cannot dedup
 *   each other.
 * - `JSON.stringify(command)`: the envelope as persisted (structured clone
 *   preserves key order, so re-reading the same row re-hashes identically).
 *   It makes the key change when the command genuinely changes — notably
 *   when conflict resolution overrides a payload, which must not be
 *   swallowed by the cached outcome of the pre-override command.
 */
export function buildPushIdempotencyKey(
  queueItemIds: readonly number[],
  command: CommandEnvelope
): string {
  const origin = [...queueItemIds].sort((a, b) => a - b).join('.')
  return `sync:${shortHash(origin)}:${shortHash(JSON.stringify(command))}`
}

export interface PushSummary {
  synced: number
  conflicted: number
  failed: number
}

export interface PullSummary {
  changesApplied: number
  newCursor: number
}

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

function entryIdOf(command: CommandEnvelope): string | null {
  return isRecord(command.payload) && typeof command.payload.entryId === 'string'
    ? command.payload.entryId
    : null
}

function canMergeUpdateCommands(previous: CommandEnvelope, next: CommandEnvelope): boolean {
  if (previous.type !== 'updateEntry' || next.type !== 'updateEntry') return false
  if (previous.dryRun || next.dryRun) return false
  if (previous.transactionId || next.transactionId) return false
  const previousEntryId = entryIdOf(previous)
  return previousEntryId !== null && previousEntryId === entryIdOf(next)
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

  const merged: CommandEnvelope = {
    ...previous,
    payload: mergedPayload,
    timestamp: next.timestamp,
  }

  if (previous.optimisticVersion !== undefined || next.optimisticVersion !== undefined) {
    merged.optimisticVersion = previous.optimisticVersion ?? next.optimisticVersion
  }

  return merged
}

function mergeableEntryIdOf(command: CommandEnvelope): string | null {
  if (command.type !== 'updateEntry' || command.dryRun || command.transactionId) return null
  return entryIdOf(command)
}

function findMergeTargetIndex(
  compacted: CompactQueueCommand[],
  command: CommandEnvelope,
  targetEntryId: string
): number {
  for (let i = compacted.length - 1; i >= 0; i--) {
    const prev = compacted[i]
    if (prev.command.transactionId || prev.command.dryRun) return -1
    if (entryIdOf(prev.command) === targetEntryId) {
      return canMergeUpdateCommands(prev.command, command) ? i : -1
    }
  }
  return -1
}

function compactQueuedCommands(
  pendingItems: Array<{ id?: number; envelope: Record<string, unknown> }>
): CompactQueueCommand[] {
  const compacted: CompactQueueCommand[] = []

  for (const item of pendingItems) {
    if (item.id === undefined) continue
    const command = item.envelope as CommandEnvelope
    const targetEntryId = mergeableEntryIdOf(command)
    const mergeTargetIndex =
      targetEntryId === null ? -1 : findMergeTargetIndex(compacted, command, targetEntryId)
    const target = mergeTargetIndex === -1 ? null : compacted[mergeTargetIndex]

    if (target) {
      target.command = mergeUpdateCommands(target.command, command)
      target.queueItemIds.push(item.id)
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
  const byTenant = new Map<string, Array<{ id?: number; envelope: Record<string, unknown> }>>()

  for (const item of pendingItems) {
    // Ticket 7: bucket by the item's proven scope, never its raw storage
    // value — absent/empty provenance is unassigned and must not batch as
    // global.
    const scope = commandScopeOf(item)
    if (scope === UNASSIGNED_TENANT_SCOPE) continue
    const tenantItems = byTenant.get(scope)
    if (tenantItems) {
      tenantItems.push(item)
      continue
    }
    byTenant.set(scope, [item])
  }

  const batches: QueueBatch[] = []
  for (const [tenantKey, tenantItems] of byTenant.entries()) {
    batches.push({
      tenantSlug: tenantSlugForScope(tenantKey),
      commands: compactQueuedCommands(tenantItems),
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

type ChangeEntityType = ChangeLogEntry['entityType']
type DeletableEntityType = Exclude<ChangeEntityType, 'schema_snapshot'>

interface ChangeBatch {
  puts: Record<ChangeEntityType, Record<string, unknown>[]>
  deletes: Record<DeletableEntityType, string[]>
}

function createChangeBatch(): ChangeBatch {
  return {
    puts: { entry: [], collection: [], relation: [], schema_snapshot: [] },
    deletes: { entry: [], collection: [], relation: [] },
  }
}

function recordChange(batch: ChangeBatch, change: ChangeLogEntry): void {
  if (change.entityType === 'schema_snapshot') {
    if (isRecord(change.payload)) batch.puts.schema_snapshot.push(change.payload)
    return
  }
  if (change.changeType === 'delete') {
    batch.deletes[change.entityType].push(change.entityId)
    return
  }
  if (change.changeType === 'create' || change.changeType === 'update') {
    if (isRecord(change.payload)) batch.puts[change.entityType].push(change.payload)
  }
}

function collectChangeBatch(changes: ChangeLogEntry[]): ChangeBatch {
  const batch = createChangeBatch()
  for (const change of changes) {
    recordChange(batch, change)
  }
  return batch
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids))
}

async function applyChangeBatch(batch: ChangeBatch): Promise<void> {
  await bulkPutOrFallback(db.collections as unknown as DexiePutTable, batch.puts.collection)
  await bulkPutOrFallback(db.entries as unknown as DexiePutTable, batch.puts.entry)
  await bulkPutOrFallback(db.relations as unknown as DexiePutTable, batch.puts.relation)
  await bulkPutOrFallback(
    db.schemaSnapshots as unknown as DexiePutTable,
    batch.puts.schema_snapshot
  )
  await bulkDeleteOrFallback(
    db.collections as unknown as DexieDeleteTable,
    uniqueIds(batch.deletes.collection)
  )
  await bulkDeleteOrFallback(
    db.entries as unknown as DexieDeleteTable,
    uniqueIds(batch.deletes.entry)
  )
  await bulkDeleteOrFallback(
    db.relations as unknown as DexieDeleteTable,
    uniqueIds(batch.deletes.relation)
  )
}

type HttpMutationPayload = { method: string; path: string; body?: unknown }

function isHttpMutation(item: CommandQueueItem): boolean {
  return (item.envelope as Record<string, unknown>).type === 'httpMutation'
}

function httpMutationPayloadOf(envelope: Record<string, unknown>): HttpMutationPayload | null {
  const payload = envelope.payload
  if (
    !isRecord(payload) ||
    typeof payload.method !== 'string' ||
    typeof payload.path !== 'string'
  ) {
    return null
  }
  return payload as HttpMutationPayload
}

async function replayHttpRequest(
  payload: HttpMutationPayload,
  // Ticket 7: the queued row's own tenant, pinned at send time — a tenant
  // switch mid-push must never replay the old tenant's mutation under the
  // new tenant. `null` pins the global route explicitly.
  tenantSlug: string | null
): Promise<boolean> {
  if (payload.method === 'POST') {
    await edenPostForTenant(payload.path, payload.body, tenantSlug)
    return true
  }
  if (payload.method === 'PUT') {
    await edenPutForTenant(payload.path, payload.body, tenantSlug)
    return true
  }
  if (payload.method === 'DELETE') {
    await edenDeleteForTenant(payload.path, tenantSlug)
    return true
  }
  return false
}

function isRetryableReplayFailure(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof SyncRequestTimeoutError) return true
  return (
    !!error &&
    typeof error === 'object' &&
    'status' in error &&
    (error as { status: number }).status >= 500
  )
}

async function replayHttpMutationCommand(
  item: CommandQueueItem,
  summary: PushSummary
): Promise<void> {
  const queueItemId = item.id
  if (queueItemId === undefined) return
  const payload = httpMutationPayloadOf(item.envelope)

  try {
    // Ticket 40: CAS-claim before dispatch (and before the malformed-payload
    // write). 0 rows written means another tab owns this row — leave it
    // untouched, count nothing, report no outcome.
    if ((await claimPendingQueueItem(queueItemId)) === 0) return

    if (!payload) {
      await db.commandQueue.update(queueItemId, {
        status: 'conflicted',
        error: 'Malformed httpMutation payload: missing or invalid method/path',
      })
      summary.conflicted += 1
      return
    }

    if (
      !(await withRequestTimeout(
        () => replayHttpRequest(payload, tenantSlugForScope(commandScopeOf(item))),
        `${payload.method} ${payload.path}`
      ))
    ) {
      await db.commandQueue.update(queueItemId, {
        status: 'conflicted',
        error: `Unsupported HTTP method: ${payload.method}`,
      })
      summary.conflicted += 1
      return
    }

    await db.commandQueue.update(queueItemId, {
      status: 'synced',
      syncedAt: new Date().toISOString(),
    })
    summary.synced += 1
  } catch (error) {
    if (isRetryableReplayFailure(error)) {
      await db.commandQueue.update(queueItemId, { status: 'pending' })
      throw error // Stop processing, retry next sync cycle
    }
    await db.commandQueue.update(queueItemId, {
      status: 'conflicted',
      error: error instanceof Error ? error.message : 'HTTP mutation replay failed',
    })
    summary.failed += 1
  }
}

/**
 * Ticket 40 (MAIN E1): compare-and-set claim — move a still-`pending` row to
 * `syncing` in one IndexedDB read-modify-write and report rows written.
 * `1` means this caller owns the row; `0` means another tab (or in-flight
 * cycle) got there first, and its dispatch must not be duplicated or its
 * status overwritten. The claim stamps `claimedAt` for the reclaim sweep.
 * The non-conditional fallback exists only for queue handles without
 * Dexie's object-`where().modify()`; the real table implements it.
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
 * Ticket 7 (MAIN E1 reclaim, fork-adapted): return abandoned `syncing`
 * claims to `pending` at drain start, scoped to the active tenant.
 *
 * A claim is reclaimable when its `claimedAt` stamp is provably older than
 * STALE_CLAIM_MAX_AGE_MS, or when it carries no stamp at all: fork builds
 * predating the field never stamped claims, so an unstamped `syncing` row
 * can never prove a live owner and would otherwise strand the edit forever.
 * The scheduler serializes drains within a tab, and server idempotency keys
 * absorb any residual cross-tab duplicate dispatch.
 */
const STALE_CLAIM_MAX_AGE_MS = 5 * 60_000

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
      if (commandScopeOf(item) !== scope) continue
      const claimedMs = item.claimedAt ? Date.parse(item.claimedAt) : NaN
      const provablyStale = Number.isFinite(claimedMs) && claimedMs <= cutoff
      if (!provablyStale && item.claimedAt) continue
      await db.commandQueue.update(item.id, { status: 'pending' })
    }
  })
}

async function revertUnprocessedCommands(
  items: CommandQueueItem[],
  processedItemIds: Set<number>
): Promise<void> {
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of items) {
      if (item.id !== undefined && !processedItemIds.has(item.id)) {
        await db.commandQueue.update(item.id, { status: 'pending' })
      }
    }
  })
}

async function applyPushResult(
  queueItemIds: number[],
  result: PushResult | undefined,
  attemptsById: ReadonlyMap<number, number>,
  summary: PushSummary
): Promise<void> {
  if (!result) {
    await markQueueItems(queueItemIds, {
      status: 'conflicted',
      error: 'Missing sync result from server',
    })
    summary.failed += queueItemIds.length
    return
  }

  if (result.status === 'success') {
    await markQueueItems(queueItemIds, {
      status: 'synced',
      syncedAt: new Date().toISOString(),
      error: undefined,
      serverState: undefined,
      concurrentRetries: undefined,
    })
    summary.synced += queueItemIds.length
    return
  }

  if (result.status === 'conflict') {
    await markQueueItems(queueItemIds, {
      status: 'conflicted',
      serverState: result.serverState,
      error: normalizePushError(result.error),
    })
    summary.conflicted += queueItemIds.length
    return
  }

  // Ticket 40 (MAIN E5): `CONCURRENT_REQUEST` is answered with `replayed`
  // UNSET because the outcome is genuinely unknown while the original
  // request holds the key. Terminal handling here would park the row in the
  // conflict inbox, and conflict resolution changes the payload — hence the
  // idempotency key — so a completion of the original execution becomes a
  // DOUBLE APPLY. Return the row to `pending` with a bounded budget; the
  // re-queue keeps the envelope intact, so the next cycle re-sends the SAME
  // key and is safe against the original request settling in between.
  if (pushErrorCode(result.error) === 'CONCURRENT_REQUEST') {
    const attempts = Math.max(
      0,
      ...queueItemIds.map((id) => (attemptsById.get(id) ?? 0) + 1)
    )
    if (attempts > MAX_CONCURRENT_REQUEST_RETRIES) {
      await markQueueItems(queueItemIds, {
        status: 'conflicted',
        concurrentRetries: attempts,
        error:
          `Server reported a concurrent execution still unresolved after ` +
          `${MAX_CONCURRENT_REQUEST_RETRIES} retries; resolve manually`,
      })
      summary.failed += queueItemIds.length
    } else {
      await markQueueItems(queueItemIds, {
        status: 'pending',
        concurrentRetries: attempts,
        error: `Server is still resolving this command (retry ${attempts}/${MAX_CONCURRENT_REQUEST_RETRIES})`,
      })
    }
    return
  }

  // Ticket 40 (MAIN E2): `failed` + `replayed` means the server already ran
  // this command and it definitively failed. Re-pushing can never change the
  // cached verdict, so the command is retired as `conflicted` — terminal and
  // visible — instead of looping through the auto-replay queue forever.
  if (result.replayed === true) {
    await markQueueItems(queueItemIds, {
      status: 'conflicted',
      error: normalizePushError(result.error) ?? 'Command already failed server-side',
      serverState: undefined,
    })
    summary.conflicted += queueItemIds.length
    return
  }

  await markQueueItems(queueItemIds, {
    status: 'conflicted',
    error: normalizePushError(result.error) ?? 'Command execution failed',
  })
  summary.failed += queueItemIds.length
}

async function applyPushBatchResults(
  batch: CompactQueueCommand[],
  results: PushResult[],
  processedItemIds: Set<number>,
  attemptsById: ReadonlyMap<number, number>,
  summary: PushSummary
): Promise<void> {
  for (let i = 0; i < batch.length; i++) {
    const compactItem = batch[i]
    const result = results[i]
    if (!compactItem) continue

    for (const queueItemId of compactItem.queueItemIds) {
      processedItemIds.add(queueItemId)
    }

    await applyPushResult(compactItem.queueItemIds, result, attemptsById, summary)
  }
}

/**
 * Ticket 40 (MAIN E3): one unit of ordered replay — either a single
 * `httpMutation` row (replayed as a direct HTTP call) or a maximal run of
 * consecutive regular commands (pushed as one batch). Walking the id-ordered
 * list instead of partitioning into "all http first, then all regular" is
 * what makes an edit-then-offline-delete sequence replay as UPDATE, DELETE,
 * UPDATE rather than DELETE, UPDATE.
 */
type ReplaySegment =
  | { kind: 'httpMutation'; item: CommandQueueItem }
  | { kind: 'regular'; items: CommandQueueItem[] }

function splitReplaySegments(items: CommandQueueItem[]): ReplaySegment[] {
  const segments: ReplaySegment[] = []
  let regularRun: CommandQueueItem[] = []

  const flushRegularRun = () => {
    if (regularRun.length === 0) return
    segments.push({ kind: 'regular', items: regularRun })
    regularRun = []
  }

  for (const item of items) {
    if (isHttpMutation(item)) {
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
 * Ticket 40: claim, batch, push and classify one maximal run of regular
 * commands, strictly inside its segment so a later httpMutation is not
 * overtaken. Rows another tab already moved off `pending` are dropped from
 * this cycle entirely; reverting unclaimed rows in the failure path would
 * clobber the owner's `syncing` write.
 */
async function pushRegularSegment(
  items: CommandQueueItem[],
  summary: PushSummary
): Promise<void> {
  if (items.length === 0) return

  const claimedRegularItems: CommandQueueItem[] = []
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of items) {
      if (item.id === undefined) continue
      if ((await claimPendingQueueItem(item.id)) > 0) {
        claimedRegularItems.push(item)
      }
    }
  })

  if (claimedRegularItems.length === 0) return

  const queueBatches = buildQueueBatches(claimedRegularItems)
  const processedItemIds = new Set<number>()
  // Ticket 40 (MAIN E5): the CONCURRENT_REQUEST retry budget lives on the
  // row, keyed by queue id so it survives compaction (a merged group takes
  // the max of its members).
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

        await db.transaction('rw', db.commandQueue, async () => {
          await applyPushBatchResults(
            batch,
            response.results,
            processedItemIds,
            attemptsById,
            summary
          )
        })
      }
    }
  } catch (error) {
    // Only revert rows this caller claimed and did not process: a row lost
    // to another tab belongs to that tab and must not be sent back.
    await revertUnprocessedCommands(claimedRegularItems, processedItemIds)
    throw error
  }
}

// fallow-ignore-next-line unused-export
export async function pushPendingCommands(): Promise<PushSummary> {
  const summary: PushSummary = { synced: 0, conflicted: 0, failed: 0 }

  await reclaimAbandonedClaims(currentCommandScope())

  const pendingItems = await db.commandQueue.where('status').equals('pending').toArray()
  const orderedPendingItems = [...pendingItems]
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    // Only drain the CURRENT tenant scope (MAIN command-scope model): queued
    // commands for other tenants stay pending until that tenant is selected,
    // instead of replaying under whatever tenant happens to be active.
    .filter((item) => commandScopeOf(item) === currentCommandScope())

  if (orderedPendingItems.length === 0) {
    return summary
  }

  // Ticket 40 (MAIN E3): one pass over the id-ordered queue. Regular runs
  // and individual httpMutation rows replay strictly in queue order; a
  // retryable failure throws out of the pass with everything behind it
  // still `pending`.
  for (const segment of splitReplaySegments(orderedPendingItems)) {
    if (segment.kind === 'httpMutation') {
      await replayHttpMutationCommand(segment.item, summary)
    } else {
      await pushRegularSegment(segment.items, summary)
    }
  }

  return summary
}

// fallow-ignore-next-line unused-export
export async function pullChanges(): Promise<PullSummary> {
  let totalChanges = 0
  let currentCursor = 0

  // Per-tenant cursor: a single shared cursor lets whichever tenant pulled
  // last decide where every tenant resumes, silently skipping changes.
  const capturedTenantSlug = getCurrentTenantSlug()
  const stateKey = syncStateKey(capturedTenantSlug)
  const syncState = await db.syncState.get(stateKey)
  currentCursor = syncState?.cursor || 0

  let hasMore = true

  while (hasMore) {
    // Ticket 40: same ceiling as push/replay — a hung pull page must not
    // wedge the drain. The timed-out page is not applied; the next cycle
    // resumes from the last committed cursor.
    const response = await withRequestTimeout(
      () =>
        edenGet<PullResponse>(`/admin/sync/pull?cursor=${currentCursor}&limit=100`, {
          tenantSlug: capturedTenantSlug,
        }),
      'GET /admin/sync/pull'
    )

    const { changes, cursor: newCursor, hasMore: serverHasMore } = response

    // Ticket 7: a tenant switch mid-pull must not land this page under the
    // captured tenant's cursor row. Abort remaining pages; the next sync
    // resumes the captured tenant from its own cursor.
    if (getCurrentTenantSlug() !== capturedTenantSlug) break

    await db.transaction(
      'rw',
      [db.collections, db.entries, db.relations, db.schemaSnapshots, db.syncState],
      async () => {
        await applyChangeBatch(collectChangeBatch(changes))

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

export async function sync(): Promise<SyncSummary> {
  const pushSummary = await pushPendingCommands()
  const pullSummary = await pullChanges()

  return {
    push: pushSummary,
    pull: pullSummary,
  }
}
