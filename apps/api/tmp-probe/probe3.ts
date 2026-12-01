import { createDb } from '../src/database/db'
const calls: string[] = []
function makeStatement(owner: string | undefined, s: string): Record<string, unknown> {
  const st: Record<string, unknown> = {}
  for (const m of ['all', 'raw', 'run', 'first', 'get']) {
    st[m] = async () => { calls.push(`${owner ?? 'none'}.${m} ${s.slice(0, 30)}`); return m === 'raw' ? [] : m === 'first' || m === 'get' ? null : { results: [], meta: {} } }
  }
  st.bind = () => st
  return st
}
function surface(label?: string): D1Database {
  const o: Record<string, unknown> = { prepare(q: string) { return makeStatement(label, q) }, async batch() { return [] }, async exec() { return { count: 0, duration: 0 } }, async dump() { return new ArrayBuffer(0) } }
  o.withSession = (bm: string) => { calls.push(`WITHSESSION ${bm}`); return surface(bm) }
  return o as unknown as D1Database
}
const dbA = createDb(surface(), { sessionBookmark: 'bm-A' })
try {
  const r = await (dbA as any).select({ id: { getSQL: () => ({}) } }).from('t')
  console.log('ok', r)
} catch (e) { console.log('ERR1', (e as Error).message.slice(0, 200)) }
console.log(calls)
