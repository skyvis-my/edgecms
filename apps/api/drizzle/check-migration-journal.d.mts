export function checkMigrationJournal(migrationsDir: string): {
  ok: boolean
  errors: string[]
  warnings: string[]
}