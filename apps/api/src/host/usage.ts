import { scheduleDeferredWork } from '@/commands/deferred-work'
import { createDb, type Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { type UsageRollupDelta, usageRepository } from '@/usage/usage.repository'


export type UsageMetric =
  | 'public_reads'
  | 'admin_mutations'
  | 'ai_tokens'
  | 'media_bytes'
  | 'entries'

export interface UsageEvent {
  tenantId: string
  tenantSlug?: string
  metric: UsageMetric
  quantity: number
  detail?: string
  timestamp: string
}

export interface UsageSink {
  record(events: UsageEvent[]): void | Promise<void>
}

export type UsageEventInput = Omit<UsageEvent, 'timestamp'> & { timestamp?: string }

export interface UsageRecorder {
  record(source: unknown, events: UsageEventInput | UsageEventInput[]): void
}

export const noopUsageSink: UsageSink = { record: () => {} }

export function createUsageRecorder(sink: UsageSink | undefined): UsageRecorder {
  if (!sink || sink === noopUsageSink) return { record: () => {} }
  return {
    record(source, input) {
      const timestamp = new Date().toISOString()
      const events = (Array.isArray(input) ? input : [input])
        .filter((e) => !!e.tenantId && Number.isFinite(e.quantity) && e.quantity !== 0)
        .map((e) => ({ ...e, timestamp: e.timestamp ?? timestamp }))
      if (events.length === 0) return
      const work = Promise.resolve().then(() => sink.record(events))
      scheduleDeferredWork(source, work, 'usage-sink')
    },
  }
}

export interface D1UsageRollupSinkOptions {
  db: D1Database | Database | (() => D1Database | Database)
  flushIntervalMs?: number
  maxBufferedRows?: number
  now?: () => number
}

export interface D1UsageRollupSink extends UsageSink {
  flush(): Promise<void>
}

function isDrizzle(value: unknown): value is Database {
  return typeof value === 'object' && value !== null && typeof (value as Database).select === 'function'
}

export function createD1UsageRollupSink(options: D1UsageRollupSinkOptions): D1UsageRollupSink {
  const flushIntervalMs = options.flushIntervalMs ?? 10_000
  const maxBufferedRows = options.maxBufferedRows ?? 50
  const now = options.now ?? Date.now
  let buffer = new Map<string, UsageRollupDelta>()
  let lastFlushAt = now()

  const resolveDb = (): Database => {
    const raw = typeof options.db === 'function' ? options.db() : options.db
    return isDrizzle(raw) ? raw : createDb(raw as D1Database)
  }

  const add = (delta: UsageRollupDelta) => {
    const key = `${delta.tenantId}\u0000${delta.day}\u0000${delta.metric}\u0000${delta.detail}`
    const existing = buffer.get(key)
    if (existing) existing.value += delta.value
    else buffer.set(key, { ...delta })
  }

  const flush = async () => {
    if (buffer.size === 0) return
    const pending = buffer
    buffer = new Map()
    lastFlushAt = now()
    const deltas = [...pending.values()].filter((d) => d.value !== 0)
    try {
      await usageRepository.addDailyDeltas(resolveDb(), deltas)
    } catch (err) {
      if (buffer.size < maxBufferedRows * 10) for (const d of deltas) add(d)
      logger.warn('usage_rollup_flush_failed', {
        rows: deltas.length,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    record(events) {
      for (const event of events) {
        add({
          tenantId: event.tenantId,
          day: event.timestamp.slice(0, 10),
          metric: event.metric,
          detail: event.detail ?? '',
          value: Math.trunc(event.quantity),
        })
      }
      if (buffer.size >= maxBufferedRows || now() - lastFlushAt >= flushIntervalMs) {
        return flush()
      }
    },
    flush,
  }
}
