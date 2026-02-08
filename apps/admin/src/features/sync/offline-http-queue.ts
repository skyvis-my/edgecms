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
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true
  }

  return shouldRetryLater(error)
}

export async function enqueueOfflineHttpMutation(
  request: OfflineHttpMutationRequest
): Promise<void> {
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
  const CONCURRENCY = 5
  for (let i = 0; i < ordered.length; i += CONCURRENCY) {
    const chunk = ordered.slice(i, i + CONCURRENCY).filter((task) => task.id !== undefined)

    await Promise.all(
      chunk.map((task) =>
        db.httpMutationQueue.update(task.id!, {
          status: 'syncing',
          error: undefined,
        })
      )
    )

    const results = await Promise.allSettled(
      chunk.map(async (task) => {
        await executeTask(task)
        return task
      })
    )

    let retryableError: unknown
    for (let index = 0; index < results.length; index++) {
      const result = results[index]
      const task = chunk[index]
      if (!task?.id) continue

      if (result?.status === 'fulfilled') {
        await db.httpMutationQueue.update(task.id, {
          status: 'synced',
          syncedAt: new Date().toISOString(),
          error: undefined,
        })
        summary.synced += 1
        continue
      }

      const error = result.reason
      if (shouldRetryLater(error)) {
        await db.httpMutationQueue.update(task.id, {
          status: 'pending',
          error: normalizeError(error),
        })
        retryableError ??= error
      } else {
        await db.httpMutationQueue.update(task.id, {
          status: 'failed',
          error: normalizeError(error),
        })
        summary.failed += 1
      }
    }

    if (retryableError) {
      throw retryableError
    }
  }

  return summary
}
