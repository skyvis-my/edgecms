import { ApiClientError } from '@/lib/api-error'
import { edenDelete, edenPost, edenPut } from '@/lib/eden-client'
import { db } from './local-db'

export type OfflineHttpMethod = 'POST' | 'PUT' | 'DELETE'

export type OfflineHttpMutationTask = {
  id?: number
  method: OfflineHttpMethod
  path: string
  body?: unknown
  status: 'pending' | 'syncing' | 'synced' | 'failed'
  createdAt: string
  syncedAt?: string
  error?: string
}

export type OfflineHttpMutationSummary = {
  synced: number
  failed: number
}

type OfflineHttpMutationRequest = {
  method: OfflineHttpMethod
  path: string
  body?: unknown
}

function normalizeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return 'Failed to sync queued HTTP mutation'
}

function shouldRetryLater(error: unknown): boolean {
  if (error instanceof ApiClientError) {
    return (error.status ?? 0) >= 500
  }
  return error instanceof TypeError
}

async function executeTask(task: OfflineHttpMutationTask): Promise<void> {
  if (task.method === 'POST') {
    await edenPost(task.path, task.body)
    return
  }

  if (task.method === 'PUT') {
    await edenPut(task.path, task.body)
    return
  }

  await edenDelete(task.path)
}

export function canQueueOfflineMutation(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return true
  }

  return shouldRetryLater(error)
}

export async function enqueueOfflineHttpMutation(request: OfflineHttpMutationRequest): Promise<void> {
  await db.httpMutationQueue.add({
    method: request.method,
    path: request.path,
    body: request.body,
    status: 'pending',
    createdAt: new Date().toISOString(),
  })
}

export async function processPendingHttpMutations(): Promise<OfflineHttpMutationSummary> {
  const summary: OfflineHttpMutationSummary = { synced: 0, failed: 0 }
  const pending = await db.httpMutationQueue.where('status').equals('pending').toArray()
  const ordered = [...pending].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))

  for (const task of ordered) {
    if (task.id === undefined) continue

    await db.httpMutationQueue.update(task.id, {
      status: 'syncing',
      error: undefined,
    })

    try {
      await executeTask(task)
      await db.httpMutationQueue.update(task.id, {
        status: 'synced',
        syncedAt: new Date().toISOString(),
        error: undefined,
      })
      summary.synced += 1
    } catch (error) {
      if (shouldRetryLater(error)) {
        await db.httpMutationQueue.update(task.id, {
          status: 'pending',
          error: normalizeError(error),
        })
        throw error
      }

      await db.httpMutationQueue.update(task.id, {
        status: 'failed',
        error: normalizeError(error),
      })
      summary.failed += 1
    }
  }

  return summary
}
