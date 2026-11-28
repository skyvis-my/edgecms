import { logger } from '@/observability/logger'


export type WaitUntilContext = {
  waitUntil: (promise: Promise<unknown>) => void
}

export type DeferredWorkScheduler = (promise: Promise<unknown>) => void

function readWaitUntil(source: unknown): ((promise: Promise<unknown>) => void) | undefined {
  if (typeof source === 'function') {
    return source as (promise: Promise<unknown>) => void
  }
  if (!source || typeof source !== 'object') return undefined
  const record = source as Record<string, unknown>
  if (typeof record.waitUntil === 'function') {
    const waitUntil = record.waitUntil as (promise: Promise<unknown>) => void
    return (promise) => waitUntil.call(source, promise)
  }
  const executionCtx = record.executionCtx
  if (executionCtx && typeof executionCtx === 'object') {
    const nested = (executionCtx as Record<string, unknown>).waitUntil
    if (typeof nested === 'function') {
      const holder = executionCtx as WaitUntilContext
      return (promise) => holder.waitUntil(promise)
    }
  }
  return undefined
}

export function getDeferredWorkScheduler(source: unknown): DeferredWorkScheduler | undefined {
  return readWaitUntil(source)
}

export function scheduleDeferredWork(
  source: unknown,
  promise: Promise<unknown>,
  task: string
): void {
  const guarded = Promise.resolve(promise).catch((err: unknown) => {
    logger.warn('deferred_work_failed', {
      task,
      error: err instanceof Error ? err.message : String(err),
    })
  })
  const scheduler = getDeferredWorkScheduler(source)
  if (scheduler) {
    try {
      scheduler(guarded)
      return
    } catch (err) {
      logger.warn('deferred_work_schedule_failed', {
        task,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  void guarded
}
