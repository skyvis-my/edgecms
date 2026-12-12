// Local synthetic fixture. Run from the repo root with Bun, never against a remote DB.
// Supply another source checkout as argv[2] to measure it with the same driver.
import { Database } from 'bun:sqlite'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'

const root = resolve(process.argv[2] ?? '.')
const api = resolve(root, 'apps/api')
const { drizzle } = await import(Bun.resolveSync('drizzle-orm/bun-sqlite', api))
const { ragService } = await import(resolve(api, 'src/ai/rag.service.ts'))
const { aiRepository } = await import(resolve(api, 'src/ai/ai.repository.ts'))
const { buildSystemPrompt } = await import(resolve(api, 'src/ai/prompts/system.ts'))
const { systemService } = await import(resolve(api, 'src/system/system.service.ts'))

const sqlite = new Database(':memory:')
sqlite.exec(`
  CREATE TABLE collections(id TEXT PRIMARY KEY, tenantId TEXT, name TEXT, slug TEXT,
    singleton INTEGER DEFAULT 0, fields TEXT, defaultLocale TEXT DEFAULT 'en',
    supportedLocales TEXT DEFAULT '["en"]', createdAt TEXT, updatedAt TEXT,
    displayName TEXT, description TEXT, icon TEXT, color TEXT, listFields TEXT,
    searchFields TEXT, defaultSort TEXT, defaultSortOrder TEXT);
  CREATE UNIQUE INDEX tenant_slug ON collections(tenantId, slug);
  CREATE TABLE entries(id TEXT PRIMARY KEY, collectionId TEXT, slug TEXT, status TEXT,
    data TEXT, version INTEGER DEFAULT 1, createdAt TEXT, updatedAt TEXT,
    publish_at TEXT, unpublish_at TEXT, tenant_id TEXT);
  CREATE INDEX status_created ON entries(collectionId, status, createdAt);
  CREATE INDEX tenant_collection ON entries(tenant_id, collectionId);
`)
const insertCollection = sqlite.prepare('INSERT INTO collections(id, tenantId, name, slug, fields) VALUES(?,?,?,?,?)')
const insertEntry = sqlite.prepare('INSERT INTO entries(id, collectionId, slug, status, data, createdAt, tenant_id) VALUES(?,?,?,?,?,?,?)')
const fields = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({
  name: 'field' + i, type: 'text', required: true, localizable: true,
})))
sqlite.transaction(() => {
  for (let i = 0; i < 100; i++) {
    const tenant = i < 20 ? 'a' : 'b'
    insertCollection.run('c' + i, tenant, 'Posts ' + i, 'posts-' + i, fields)
    for (let j = 0; j < 500; j++) {
      const n = i * 500 + j
      const data = i < 20 ? JSON.stringify({ title: 'Post ' + n, body: 'Edge CMS search '.repeat(16) + j }) : '{}'
      insertEntry.run('e' + n, 'c' + i, 'post-' + n, 'published', data, String(n).padStart(6, '0'), j % 2 ? tenant : null)
    }
  }
})()
const statements = new Map<string, unknown[]>()
let count = 0
const db = drizzle(sqlite, { logger: { logQuery(query: string, params: unknown[]) {
  count++
  statements.set(query, params)
} } })
async function measure(name: string, repetitions: number, run: () => Promise<unknown>) {
  for (let i = 0; i < 12; i++) await run()
  statements.clear()
  count = 0
  const elapsed = []
  const usage = process.cpuUsage()
  let result
  for (let i = 0; i < repetitions; i++) {
    const start = performance.now()
    result = await run()
    elapsed.push(+(performance.now() - start).toFixed(4))
  }
  const cpu = process.cpuUsage(usage)
  const bytes = JSON.stringify(result)
  const plans = [...statements].map(([sql, params]) =>
    sqlite.query('EXPLAIN QUERY PLAN ' + sql).all(...params).map((row) => row.detail))
  console.log(JSON.stringify({
    name, bun: Bun.version, calls: repetitions, sqlPerCall: count / repetitions, plans,
    cpuMsPerCall: (cpu.user + cpu.system) / repetitions / 1000, elapsed,
    bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'),
    rss: process.memoryUsage.rss(),
  }))
}
await measure('dashboard', 50, () => systemService.getStats(db, 'a'))
await measure('scoped-prompt', 100, async () => {
  const pack = await aiRepository.buildContextPack(db, {
    tenantId: 'a', collectionSlug: 'posts-0', entryId: 'e0', locale: 'en',
  })
  return buildSystemPrompt({ collections: pack.collections, currentLocale: pack.locale })
})
await measure('rag-500', 30, () => ragService.searchRag({
  db, tenantId: 'a', query: 'Edge CMS search', limit: 5,
}))
sqlite.close()
