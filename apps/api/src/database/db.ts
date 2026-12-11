import { drizzle } from 'drizzle-orm/d1'
import { createD1QueryLogger, isD1QueryLoggingEnabled } from '@/database/query-logger'

export interface CreateDbOptions {
  sessionBookmark?: string
  sessionToken?: string
}

const dbClientCache = new WeakMap<object, ReturnType<typeof drizzle>>()
const dbLoggingClientCache = new WeakMap<object, ReturnType<typeof drizzle>>()

export function createDb(d1: D1Database, options?: CreateDbOptions) {
  const bookmark = options?.sessionBookmark ?? options?.sessionToken
  const queryLogging = isD1QueryLoggingEnabled()
  const cache = queryLogging ? dbLoggingClientCache : dbClientCache
  if (!bookmark && typeof d1 === 'object' && d1 !== null) {
    const cached = cache.get(d1)
    if (cached) return cached
  }
  let targetD1 = d1
  if (bookmark && typeof (d1 as unknown as { withSession?: (s: string) => D1Database }).withSession === 'function') {
    targetD1 = (d1 as unknown as { withSession: (s: string) => D1Database }).withSession(bookmark)
  }
  // Opt-in query logging (EDGE_DEBUG_QUERIES; set at bootstrap). Logging
  // instances cache separately so the default path/d1 identity is untouched.
  const db = drizzle(targetD1, {
    logger: queryLogging ? createD1QueryLogger() : undefined,
  })
  if (!bookmark && typeof d1 === 'object' && d1 !== null) {
    cache.set(d1, db)
  }
  return db
}

export type Database = ReturnType<typeof createDb>
