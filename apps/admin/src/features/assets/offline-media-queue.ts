import { db } from '@/features/sync/local-db'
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
    }
  | {
      id?: number
      type: 'move'
      payload: MoveTaskPayload
      status: MediaTaskStatus
      createdAt: string
      syncedAt?: string
      error?: string
    }
  | {
      id?: number
      type: 'delete'
      payload: DeleteTaskPayload
      status: MediaTaskStatus
      createdAt: string
      syncedAt?: string
      error?: string
    }

export async function enqueueMediaUpload(payload: UploadTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'upload',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
  })
}

export async function enqueueMediaMove(payload: MoveTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'move',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
  })
}

export async function enqueueMediaDelete(payload: DeleteTaskPayload): Promise<void> {
  await db.mediaQueue.add({
    type: 'delete',
    payload,
    status: 'pending',
    createdAt: new Date().toISOString(),
  })
}

export async function countPendingMediaTasks(): Promise<number> {
  return db.mediaQueue.where('status').equals('pending').count()
}

export async function processMediaQueue(ops: {
  upload: (payload: UploadTaskPayload) => Promise<void>
  move: (payload: MoveTaskPayload) => Promise<void>
  deleteAssets: (payload: DeleteTaskPayload) => Promise<void>
}): Promise<void> {
  const pending = (await db.mediaQueue.where('status').equals('pending').toArray()) as MediaTask[]
  let firstError: unknown = null

  for (const task of pending) {
    if (task.id === undefined) continue
    await db.mediaQueue.update(task.id, { status: 'syncing', error: undefined })
    try {
      if (task.type === 'upload') {
        await ops.upload(task.payload)
      } else if (task.type === 'move') {
        await ops.move(task.payload)
      } else {
        await ops.deleteAssets(task.payload)
      }
      await db.mediaQueue.update(task.id, {
        status: 'synced',
        syncedAt: new Date().toISOString(),
        error: undefined,
      })
    } catch (error) {
      await db.mediaQueue.update(task.id, {
        status: 'pending',
        error: error instanceof Error ? error.message : 'Failed to sync media task',
      })
      firstError ??= error
    }
  }

  if (firstError) {
    throw firstError
  }
}
