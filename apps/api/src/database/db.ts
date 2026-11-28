import { drizzle } from 'drizzle-orm/d1'

export interface CreateDbOptions {
  sessionBookmark?: string
  sessionToken?: string
}

const dbClientCache = new WeakMap<object, ReturnType<typeof drizzle>>()

export function createDb(d1: D1Database, options?: CreateDbOptions) {
  const bookmark = options?.sessionBookmark ?? options?.sessionToken
  if (!bookmark && typeof d1 === 'object' && d1 !== null) {
    const cached = dbClientCache.get(d1)
    if (cached) return cached
  }
  let targetD1 = d1
  if (bookmark && typeof (d1 as unknown as { withSession?: (s: string) => D1Database }).withSession === 'function') {
    targetD1 = (d1 as unknown as { withSession: (s: string) => D1Database }).withSession(bookmark)
  }
  const db = drizzle(targetD1)
  if (!bookmark && typeof d1 === 'object' && d1 !== null) {
    dbClientCache.set(d1, db)
  }
  return db
}

export type Database = ReturnType<typeof createDb>
