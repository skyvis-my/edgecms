import { db } from '@/features/sync/local-db'
import {
  currentCommandScope,
} from '@/features/sync/command-scope'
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
    }

type MediaQueueOps = {
  upload: (payload: UploadTaskPayload) => Promise<void>
  move: (payload: MoveTaskPayload) => Promise<void>
  deleteAssets: (payload: DeleteTaskPayload) => Promise<void>
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Failed to sync media task'
}

function isPermanentUploadFailure(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  const code = (error as { code?: unknown }).code
  return (
    typeof status === 'number' ||
    (typeof code === 'string' && code.startsWith('ASSET_')) ||
    code === 'IMAGE_PROCESSING_FAILED'
  )
}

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
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
  })
}

export async function enqueueMediaMove(payload: MoveTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'move',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
  })
}

export async function enqueueMediaDelete(payload: DeleteTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'delete',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
    tenantSlug: currentCommandScope(),
  })
}

function markTaskSyncing(id: number) {
  return db.mediaQueue.update(id, { status: 'syncing', error: undefined })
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
  await markTaskSyncing(id)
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
  const seenUploads = new Set<string>()
  let firstError: unknown = null

  for (const task of pending) {
    if (currentCommandScope() !== scope) break
    const taskError = await processTask(task, ops, seenUploads)
    firstError ??= taskError
  }

  if (firstError) {
    throw firstError
  }
}
