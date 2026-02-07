import { and, eq, gt } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { changeLog } from '@/database/schema'

export type SyncChangeRow = typeof changeLog.$inferSelect

export const syncRepository = {
  async findChangesAfterCursor(
    db: Database,
    params: { cursor: number; limit: number; tenantScope?: string }
  ): Promise<SyncChangeRow[]> {
    const { cursor, limit, tenantScope } = params

    return db
      .select()
      .from(changeLog)
      .where(
        tenantScope
          ? and(gt(changeLog.sequence, cursor), eq(changeLog.tenantScope, tenantScope))
          : gt(changeLog.sequence, cursor)
      )
      .orderBy(changeLog.sequence)
      .limit(limit + 1)
  },
}
