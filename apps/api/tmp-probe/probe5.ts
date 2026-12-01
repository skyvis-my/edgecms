import { createDb } from '../src/database/db'
const base = { prepare: () => ({}), batch: async () => [], exec: async () => ({}), dump: async () => new ArrayBuffer(0) } as unknown as D1Database
const sessBase = { prepare: () => ({}), batch: async () => [], exec: async () => ({}), dump: async () => new ArrayBuffer(0), withSession: () => sessBase } as unknown as D1Database
const plain = createDb(base)
const sess = createDb(sessBase, { sessionBookmark: 'x' })
for (const [label, d] of [['plain', plain], ['session', sess]] as const) {
  console.log('---', label)
  console.log('  $client === ?')
  const c = (d as any).$client
  console.log('   $client keys:', c && typeof c === 'object' ? Object.keys(c) : c)
  console.log('   $client===base', c === base, ' $client===sessBase', c === sessBase)
  const s = (d as any).session
  console.log('   session.client keys:', s?.client && Object.keys(s.client))
  console.log('   session.client===base', s?.client === base, ' ===sessBase', s?.client === sessBase)
  console.log('   has withSession on client?', typeof s?.client?.withSession)
}
