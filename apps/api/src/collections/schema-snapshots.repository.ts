import { desc, eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { schemaSnapshots } from '@/database/schema'

type SchemaSnapshotRow = typeof schemaSnapshots.$inferSelect

export const schemaSnapshotsRepository = {
  // R42 PE-180: id-only probe for sync's memo check — avoids hydrating
  // the full snapshot row (large JSON) on every pull.
  async findLatestSnapshotId(db: Database, tenantId: string): Promise<string | undefined> {
    const rows = await db
      .select({ id: schemaSnapshots.id })
      .from(schemaSnapshots)
      .where(eq(schemaSnapshots.tenantId, tenantId))
      .orderBy(desc(schemaSnapshots.schemaVersion))
      .limit(1)
    return rows[0]?.id
  },

  async findLatestSnapshot(
    db: Database,
    tenantId: string
  ): Promise<SchemaSnapshotRow | undefined> {
    const rows = await db
      .select()
      .from(schemaSnapshots)
      .where(eq(schemaSnapshots.tenantId, tenantId))
      .orderBy(desc(schemaSnapshots.schemaVersion))
      .limit(1)
    return rows[0]
  },

  async createSnapshot(
    db: Database,
    values: {
      tenantId: string
      schemaVersion: number
      payload: Record<string, unknown>
    }
  ): Promise<void> {
    await db.insert(schemaSnapshots).values({
      id: crypto.randomUUID(),
      tenantId: values.tenantId,
      schemaVersion: values.schemaVersion,
      payload: values.payload,
      createdAt: new Date().toISOString(),
    })
  },
}
