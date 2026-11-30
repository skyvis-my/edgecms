import { readdir } from 'node:fs/promises'

export function previewD1Migrations(ledger: unknown, files: string[]) {
  const result = Array.isArray(ledger) && ledger.length === 1 ? ledger[0] : ledger
  if (
    !result || typeof result !== 'object' || !('results' in result) ||
    !Array.isArray(result.results) || result.results.some(
      (row) => !row || typeof row.name !== 'string' || row.name.length === 0,
    )
  ) throw new Error('Invalid D1 migration ledger')

  const applied = new Set<string>(result.results.map((row) => row.name))
  const migrations = files.filter((name) => name.endsWith('.sql')).sort()
  const known = new Set(migrations)
  const unknown = [...applied].filter((name) => !known.has(name))
  if (unknown.length > 0) {
    throw new Error(`Database has applied migrations missing from this candidate: ${unknown.join(', ')}`)
  }
  return migrations.filter((name) => !applied.has(name)).map((name) => ({ name, status: 'Pending' }))
}

if (import.meta.main) {
  const [appliedPath, migrationsDir, pendingPath] = process.argv.slice(2)
  if (!appliedPath || !migrationsDir || !pendingPath) {
    throw new Error('Usage: bun scripts/preview-d1-migrations.ts <applied.json> <migration directory> <pending.json>')
  }

  const ledger = await Bun.file(appliedPath).json()
  const pending = previewD1Migrations(ledger, await readdir(migrationsDir))
  await Bun.write(pendingPath, JSON.stringify(pending, null, 2))
  console.log(`Pending migrations: ${pending.length}`)
  for (const migration of pending) console.log(`PENDING ${migration.name}`)
}
