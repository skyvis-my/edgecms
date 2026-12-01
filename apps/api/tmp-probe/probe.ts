import { createDb } from '../src/database/db'
const buckets = new Map<string, string[]>()
function rec(owner: string | undefined, sql: string) {
  const k = owner ?? 'unsessioned'
  const b = buckets.get(k); if (b) b.push(sql); else buckets.set(k, [sql])
}
function makeStatement(owner: string | undefined, sql: string): Record<string, unknown> {
  const s: Record<string, unknown> = {
    bind() { return s },
    async all() { rec(owner, sql); return { results: [], meta: {} } },
    async raw() { rec(owner, sql); return [] },
    async first() { rec(owner, sql); return null },
    async run() { rec(owner, sql); return { results: [], meta: {} } },
    async get() { rec(owner, sql); return null },
  }
  return s
}
function surface(label?: string): D1Database {
  const o: Record<string, unknown> = {
    prepare(sql: string) { console.log('PREPARE', label, sql.slice(0,60)); return makeStatement(label, sql) },
    async batch() { return [] }, async exec() { return { count: 0, duration: 0 } }, async dump() { return new ArrayBuffer(0) },
  }
  o.withSession = (bm: string) => { console.log('WITHSESSION', bm); if (!buckets.has(bm)) buckets.set(bm, []); return surface(bm) }
  return o as unknown as D1Database
}
const dbA = createDb(surface(), { sessionBookmark: 'bm-A' })
console.log('has select?', typeof (dbA as any).select)
try {
  const rows = await (dbA as any).select({ id: { name: 'id' } as any }).from?.({}) 
  console.log('rows', rows)
} catch (e) { console.log('ERR', (e as Error).message) }
console.log([...buckets.keys()])
