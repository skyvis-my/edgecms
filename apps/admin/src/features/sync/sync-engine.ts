import type { CommandEnvelope } from '@/features/commands/command-builder'
import { edenDelete, edenGet, edenPost, edenPostForTenant, edenPut } from '@/lib/eden-client'
import { db, type CommandQueueItem } from './local-db'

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
    const tenantSlug = item.tenantSlug ?? null
    const tenantKey = tenantSlug ?? '__global__'
    const tenantItems = byTenant.get(tenantKey)
    if (tenantItems) {
      tenantItems.push(item)
      continue
    }
    byTenant.set(tenantKey, [item])
  }

  const batches: QueueBatch[] = []
  for (const [tenantKey, tenantItems] of byTenant.entries()) {
    batches.push({
      tenantSlug: tenantKey === '__global__' ? null : tenantKey,
      commands: compactQueuedCommands(tenantItems),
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

async function replayHttpRequest(payload: HttpMutationPayload): Promise<boolean> {
  if (payload.method === 'POST') {
    await edenPost(payload.path, payload.body)
    return true
  }
  if (payload.method === 'PUT') {
    await edenPut(payload.path, payload.body)
    return true
  }
  if (payload.method === 'DELETE') {
    await edenDelete(payload.path)
    return true
  }
  return false
}

function isRetryableReplayFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true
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

  if (!payload) {
    await db.commandQueue.update(queueItemId, {
      status: 'conflicted',
      error: 'Malformed httpMutation payload: missing or invalid method/path',
    })
    summary.conflicted += 1
    return
  }

  try {
    await db.commandQueue.update(queueItemId, { status: 'syncing' })

    if (!(await replayHttpRequest(payload))) {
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

async function markCommandsSyncing(items: CommandQueueItem[]): Promise<void> {
  await db.transaction('rw', db.commandQueue, async () => {
    for (const item of items) {
      if (item.id !== undefined) {
        await db.commandQueue.update(item.id, { status: 'syncing' })
      }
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
  summary: PushSummary
): Promise<void> {
  for (let i = 0; i < batch.length; i++) {
    const compactItem = batch[i]
    const result = results[i]
    if (!compactItem) continue

    for (const queueItemId of compactItem.queueItemIds) {
      processedItemIds.add(queueItemId)
    }

    await applyPushResult(compactItem.queueItemIds, result, summary)
  }
}

// fallow-ignore-next-line unused-export
export async function pushPendingCommands(): Promise<PushSummary> {
  const summary: PushSummary = { synced: 0, conflicted: 0, failed: 0 }

  const pendingItems = await db.commandQueue.where('status').equals('pending').toArray()
  const orderedPendingItems = [...pendingItems].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))

  if (orderedPendingItems.length === 0) {
    return summary
  }

  const httpMutationItems = orderedPendingItems.filter(isHttpMutation)
  const regularItems = orderedPendingItems.filter((item) => !isHttpMutation(item))

  for (const item of httpMutationItems) {
    await replayHttpMutationCommand(item, summary)
  }

  if (regularItems.length === 0) {
    return summary
  }

  await markCommandsSyncing(regularItems)

  const queueBatches = buildQueueBatches(regularItems)
  const processedItemIds = new Set<number>()

  try {
    for (const queueBatch of queueBatches) {
      const compactCommands = queueBatch.commands
      for (let offset = 0; offset < compactCommands.length; offset += PUSH_BATCH_SIZE) {
        const batch = compactCommands.slice(offset, offset + PUSH_BATCH_SIZE)
        const response = await edenPostForTenant<PushResponse>(
          '/admin/sync/push',
          {
            commands: batch.map((item) => item.command),
          },
          queueBatch.tenantSlug
        )

        await db.transaction('rw', db.commandQueue, async () => {
          await applyPushBatchResults(batch, response.results, processedItemIds, summary)
        })
      }
    }
  } catch (error) {
    await revertUnprocessedCommands(regularItems, processedItemIds)
    throw error
  }

  return summary
}

// fallow-ignore-next-line unused-export
export async function pullChanges(): Promise<PullSummary> {
  let totalChanges = 0
  let currentCursor = 0

  const syncState = await db.syncState.get('global')
  currentCursor = syncState?.cursor || 0

  let hasMore = true

  while (hasMore) {
    const response = await edenGet<PullResponse>(
      `/admin/sync/pull?cursor=${currentCursor}&limit=100`
    )

    const { changes, cursor: newCursor, hasMore: serverHasMore } = response

    await db.transaction(
      'rw',
      [db.collections, db.entries, db.relations, db.schemaSnapshots, db.syncState],
      async () => {
        await applyChangeBatch(collectChangeBatch(changes))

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

export async function sync(): Promise<SyncSummary> {
  const pushSummary = await pushPendingCommands()
  const pullSummary = await pullChanges()

  return {
    push: pushSummary,
    pull: pullSummary,
  }
}
