import { and, eq, gt, isNull } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { changeLog } from '@/database/schema'

export type SyncChangeRow = typeof changeLog.$inferSelect

export const syncRepository = {
  async findChangesAfterCursor(
    db: Database,
    params: { cursor: number; limit: number; tenantScope?: string; includeAllTenants?: boolean }
  ): Promise<SyncChangeRow[]> {
    const { cursor, limit, tenantScope, includeAllTenants = false } = params

    return db
      .select()
      .from(changeLog)
      .where(
        includeAllTenants
          ? gt(changeLog.sequence, cursor)
          : tenantScope
            ? and(gt(changeLog.sequence, cursor), eq(changeLog.tenantScope, tenantScope))
            : and(gt(changeLog.sequence, cursor), isNull(changeLog.tenantScope))
      )
      .orderBy(changeLog.sequence)
      .limit(limit + 1)
  },
}
