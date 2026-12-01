import { createDb } from '../src/database/db'
const base = { prepare: () => ({}), batch: async () => [], exec: async () => ({}), dump: async () => new ArrayBuffer(0) } as unknown as D1Database
console.log('plain {} :', typeof (createDb(base) as any).$client?.withSession)
const sBase = Object.assign({}, base, { withSession: () => sBase }) as unknown as D1Database
console.log('session  :', typeof (createDb(sBase, { sessionBookmark: 'b' }) as any).$client?.withSession)
console.log('empty obj db:', typeof ({} as any).$client)
