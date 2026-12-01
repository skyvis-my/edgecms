import { createDb } from '../src/database/db'
const base = { prepare: () => ({}), batch: async () => [], exec: async () => ({}), dump: async () => new ArrayBuffer(0) } as unknown as D1Database
const plain = createDb(base)
const sess = createDb(base, { sessionBookmark: 'x' })
for (const [label, d] of [['plain', plain], ['session', sess]] as const) {
  console.log('---', label)
  for (const k of Object.keys(d as object)) console.log(' ', k, typeof (d as any)[k])
  console.log('  .d1 === base?', (d as any).d1 === base)
  console.log('  .session?.db === base?', (d as any).session?.db === base)
  console.log('  session keys:', (d as any).session ? Object.keys((d as any).session) : null)
}
