import { db } from '@/features/sync/local-db'
import {
  currentCommandScope,
} from '@/features/sync/command-scope'
import { readCachedSession } from '@/lib/session-fetch'

function currentMediaOwnerId(): string | undefined {
  const raw = readCachedSession()?.user?.id
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}
import type { UploadAssetInput } from './api'

type MediaTaskStatus = 'pending' | 'syncing' | 'synced' | 'failed'

type UploadTaskPayload = UploadAssetInput
type MoveTaskPayload = { assetId: string; filename: string }
type DeleteTaskPayload = { ids: string[] }

type MediaTask =
  | {
      id?: number
      type: 'upload'
      payload: UploadTaskPayload
      status: MediaTaskStatus
      createdAt: string
      syncedAt?: string
      error?: string
      tenantSlug?: string
      ownerUserId?: string
      claimedAt?: string
    }
  | {
      id?: number
      type: 'move'
      payload: MoveTaskPayload
      status: MediaTaskStatus
      createdAt: string
      syncedAt?: string
      error?: string
      tenantSlug?: string
      ownerUserId?: string
      claimedAt?: string
    }
  | {
      id?: number
      type: 'delete'
      payload: DeleteTaskPayload
      status: MediaTaskStatus
      createdAt: string
      syncedAt?: string
      error?: string
      tenantSlug?: string
      ownerUserId?: string
      claimedAt?: string
    }

type MediaQueueOps = {
  upload: (payload: UploadTaskPayload) => Promise<void>
  move: (payload: MoveTaskPayload) => Promise<void>
  deleteAssets: (payload: DeleteTaskPayload) => Promise<void>
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Failed to sync media task'
}

/**
 * Permanent = the same payload will never succeed (client error), so the
 * task is parked as failed instead of retrying forever. 5xx (incl. the
 * API's transient 503 ASSET_STORAGE_FAILED), 408, and 429 are transient:
 * the task returns to pending and the next drain retries it. Previously
 * ANY numeric status counted as permanent, so every Eden error (which
 * always carries a status) dropped transient failures permanently.
 */
export function isPermanentUploadFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  const code = (error as { code?: unknown }).code
  if (typeof status === 'number') {
    return status >= 400 && status < 500 && status !== 408 && status !== 429
  }
  if (code === 'ASSET_STORAGE_FAILED') return false
  return (
    (typeof code === 'string' && code.startsWith('ASSET_')) ||
    code === 'IMAGE_PROCESSING_FAILED'
  )
}

/** A syncing task untouched this long is presumed abandoned (killed tab). */
export const MEDIA_TASK_CLAIM_STALE_MS = 5 * 60 * 1000

function getUploadFingerprint(payload: UploadTaskPayload) {
  return JSON.stringify({
    filename: payload.filename,
    mimeType: payload.mimeType,
    contentBase64: payload.contentBase64,
    width: payload.width ?? null,
    height: payload.height ?? null,
    variants: payload.variants ?? [],
  })
}

export async function enqueueMediaUpload(payload: UploadTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'upload',
    // Persist a stable idempotency key with the task: if the upload commits
    // server-side but the response is lost, the replay derives the same
    // asset id instead of creating a duplicate (MAIN parity).
    payload: { ...payload, clientRequestId: payload.clientRequestId ?? crypto.randomUUID() },
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
    // R35 P2-15: stamp the enqueueing user like the command queue.
    ownerUserId: currentMediaOwnerId(),
  })
}

export async function enqueueMediaMove(payload: MoveTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'move',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
    // R35 P2-15: stamp the enqueueing user like the command queue.
    ownerUserId: currentMediaOwnerId(),
  })
}

export async function enqueueMediaDelete(payload: DeleteTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'delete',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
    // R35 P2-15: stamp the enqueueing user like the command queue.
    ownerUserId: currentMediaOwnerId(),
  })
}

async function markTaskSyncing(id: number): Promise<number> {
  // R35 P2-15: CAS claim (command-queue parity) — only a still-pending
  // row may transition; drivers without modify() fall back to update.
  const claimTable = db.mediaQueue as unknown as {
    where(keys: { id: number; status: string }): {
      modify?: (changes: Record<string, unknown>) => Promise<number>
    }
  }
  const claim = claimTable.where({ id, status: 'pending' })
  if (typeof claim.modify === 'function') {
    return claim.modify({
      status: 'syncing',
      claimedAt: new Date().toISOString(),
      error: undefined,
    })
  }
  await db.mediaQueue.update(id, {
    status: 'syncing',
    claimedAt: new Date().toISOString(),
    error: undefined,
  })
  return 1
}

function markTaskSynced(id: number) {
  return db.mediaQueue.update(id, {
    status: 'synced',
    syncedAt: new Date().toISOString(),
    error: undefined,
  })
}

function resolveFailureStatus(task: MediaTask, error: unknown): MediaTaskStatus {
  if (task.type !== 'upload') return 'pending'
  return isPermanentUploadFailure(error) ? 'failed' : 'pending'
}

async function recordTaskFailure(id: number, task: MediaTask, error: unknown) {
  await db.mediaQueue.update(id, {
    status: resolveFailureStatus(task, error),
    error: getErrorMessage(error),
  })
}

async function replayUpload(
  payload: UploadTaskPayload,
  ops: MediaQueueOps,
  seenUploads: Set<string>,
) {
  const fingerprint = getUploadFingerprint(payload)
  if (seenUploads.has(fingerprint)) return
  await ops.upload(payload)
  seenUploads.add(fingerprint)
}

async function replayTask(task: MediaTask, ops: MediaQueueOps, seenUploads: Set<string>) {
  if (task.type === 'upload') {
    await replayUpload(task.payload, ops, seenUploads)
    return
  }
  if (task.type === 'move') {
    await ops.move(task.payload)
    return
  }
  await ops.deleteAssets(task.payload)
}

async function processTask(
  task: MediaTask,
  ops: MediaQueueOps,
  seenUploads: Set<string>,
): Promise<unknown> {
  const id = task.id
  if (id === undefined) return null
  const claimedCount = await markTaskSyncing(id)
  if (claimedCount === 0) return null
  try {
    await replayTask(task, ops, seenUploads)
    await markTaskSynced(id)
    return null
  } catch (error) {
    await recordTaskFailure(id, task, error)
    return error
  }
}

export async function processMediaQueue(ops: MediaQueueOps): Promise<void> {
  // Tenant-scope capture (v7): only this scope's tasks drain. Other tenants'
  // (and unassigned) rows stay pending untouched, and a tenant switch during
  // the drain stops it before the next task starts — ops are ambient-tenant,
  // so starting a task after a switch would replay it under the wrong tenant.
  // R14 P1-13: purge synced rows from earlier drains (full base64 payloads
  // must not accumulate forever in IndexedDB).
  try {
    await db.mediaQueue.where('status').equals('synced').delete()
  } catch {
    // Sweep failure must never block the drain.
  }
  const scope = currentCommandScope()
  // Indexed drain (v7 [tenantSlug+status]): read only this scope's pending
  // rows instead of loading every tenant's pending backlog and filtering
  // in JS. Unstamped legacy rows resolve to __unassigned__ via
  // commandScopeOf and are never in this scope's index range — same
  // exclusion as the previous JS filter.
  const pending = (await db.mediaQueue
    .where('[tenantSlug+status]')
    .equals([scope, 'pending'])
    .toArray()) as MediaTask[]
  // Reclaim abandoned syncing tasks (tab killed mid-upload): without this
  // they strand in 'syncing' forever — never re-drained, never counted.
  // Legacy rows have no claimedAt and reclaim immediately; fresh claims
  // from a live drain in another tab are left alone (MAIN parity).
  const syncing = ((await db.mediaQueue
    .where('[tenantSlug+status]')
    .equals([scope, 'syncing'])
    .toArray()) as MediaTask[]).filter((task) => task.status === 'syncing')
  const nowMs = Date.now()
  for (const task of syncing) {
    const claimedMs = task.claimedAt ? Date.parse(task.claimedAt) : Number.NaN
    if (Number.isNaN(claimedMs) || nowMs - claimedMs >= MEDIA_TASK_CLAIM_STALE_MS) {
      if (task.id !== undefined) {
        await db.mediaQueue.update(task.id, { status: 'pending', claimedAt: undefined })
      }
      pending.push({ ...task, status: 'pending', claimedAt: undefined })
    }
  }
  const seenUploads = new Set<string>()
  let firstError: unknown = null

  // R35 P2-15: owner-scoped drain (command-queue parity) — stamped rows
  // owned by another user (or with unknown owner) stay queued.
  const mediaOwnerIdRaw = readCachedSession()?.user?.id
  const mediaCurrentOwnerId =
    typeof mediaOwnerIdRaw === 'string' && mediaOwnerIdRaw.length > 0 ? mediaOwnerIdRaw : undefined
  const ownedPending = pending.filter(
    (task: MediaTask) =>
      !task.ownerUserId ||
      (mediaCurrentOwnerId !== undefined && task.ownerUserId === mediaCurrentOwnerId)
  )
  for (const task of ownedPending) {
    if (currentCommandScope() !== scope) break
    const taskError = await processTask(task, ops, seenUploads)
    firstError ??= taskError
  }

  if (firstError) {
    throw firstError
  }
}
