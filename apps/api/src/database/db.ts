import { drizzle } from 'drizzle-orm/d1'
import { createD1QueryLogger, isD1QueryLoggingEnabled } from '@/database/query-logger'

/**
 * Creates a typed Drizzle ORM instance configured for Cloudflare D1.
 *
 * This function accepts the D1 binding from the Cloudflare Worker environment
 * and returns a Drizzle instance ready for querying. It is designed to be
 * called from ElysiaJS route handlers that have access to the Worker env.
 *
 * @example
 * ```ts
 * import { createDb } from '@/database/db'
 *
 * // In an ElysiaJS route handler with access to env:
 * const db = createDb(env.DB)
 * const results = await db.select().from(someTable)
 * ```
 */
export interface CreateDbOptions {
  sessionBookmark?: string
}

export function createDb(d1: D1Database, options?: CreateDbOptions) {
  let targetD1 = d1
  if (options?.sessionBookmark && typeof (d1 as unknown as { withSession?: (s: string) => D1Database }).withSession === 'function') {
    targetD1 = (d1 as unknown as { withSession: (s: string) => D1Database }).withSession(options.sessionBookmark)
  }
  // Opt-in query logging (EDGE_DEBUG_QUERIES; set at bootstrap). The logger
  // object is only attached when enabled so the default path is untouched.
  return drizzle(targetD1, {
    logger: isD1QueryLoggingEnabled() ? createD1QueryLogger() : undefined,
  })
}

/** The Drizzle D1 instance type, for use in repositories and service layers. */
export type Database = ReturnType<typeof createDb>
