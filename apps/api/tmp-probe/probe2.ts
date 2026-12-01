import { sql } from 'drizzle-orm'
import { createDb } from '../src/database/db'
const buckets = new Map<string, string[]>()
function rec(owner: string | undefined, s: string) { const k = owner ?? 'unsessioned'; const b = buckets.get(k); if (b) b.push(s); else buckets.set(k, [s]) }
function makeStatement(owner: string | undefined, s: string): Record<string, unknown> {
  const st: Record<string, unknown> = {
    bind() { return st },
    async all() { rec(owner, s); return { results: [], meta: {} } },
    async raw() { rec(owner, s); return [] },
    async run() { rec(owner, s); return { results: [], meta: {} } },
    async first() { rec(owner, s); return null },
    async get() { rec(owner, s); return null },
  }
  return st
}
function surface(label?: string): D1Database {
  const o: Record<string, unknown> = { prepare(q: string) { console.log('PREPARE label=', label, q.slice(0, 40)); return makeStatement(label, q) }, async batch() { return [] }, async exec() { return { count: 0, duration: 0 } }, async dump() { return new ArrayBuffer(0) } }
  o.withSession = (bm: string) => { console.log('WITHSESSION', bm); if (!buckets.has(bm)) buckets.set(bm, []); return surface(bm) }
  return o as unknown as D1Database
}
const dbA = createDb(surface(), { sessionBookmark: 'bm-A' })
await (dbA as any).getSQL ? null : null
try { await dbA.execute(sql`select 1`) } catch (e) { console.log('ERR', (e as Error).message) }
console.log('buckets', [...buckets.entries()].map(([k, v]) => `${k}:${v.length}`))
