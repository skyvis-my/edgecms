import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { signupInvites } from '@/database/schema'

export type SignupInviteRow = typeof signupInvites.$inferSelect
type SignupInviteInsert = typeof signupInvites.$inferInsert

export const invitesRepository = {
  async create(db: Database, data: SignupInviteInsert): Promise<SignupInviteRow> {
    const rows = await db.insert(signupInvites).values(data).returning()
    const row = rows[0]
    if (!row) throw new Error('Failed to create invite: insert returned no rows')
    return row
  },

  async findByTokenHash(db: Database, tokenHash: string): Promise<SignupInviteRow | undefined> {
    const rows = await db
      .select()
      .from(signupInvites)
      .where(eq(signupInvites.tokenHash, tokenHash))
      .limit(1)
    return rows[0]
  },

  async findById(db: Database, id: string): Promise<SignupInviteRow | undefined> {
    const rows = await db.select().from(signupInvites).where(eq(signupInvites.id, id)).limit(1)
    return rows[0]
  },

  async list(db: Database, limit = 100): Promise<SignupInviteRow[]> {
    return db
      .select()
      .from(signupInvites)
      .orderBy(desc(signupInvites.createdAt))
      .limit(Math.min(200, Math.max(1, limit)))
      .all()
  },

  // R42 PE-147/PE-150: tenant-scoped list — the global newest-100 window
  // silently dropped a tenant's older invites once other tenants filled it.
  async listForTenant(db: Database, tenantId: string, limit = 100): Promise<SignupInviteRow[]> {
    return db
      .select()
      .from(signupInvites)
      .where(eq(signupInvites.tenantId, tenantId))
      .orderBy(desc(signupInvites.createdAt))
      .limit(Math.min(200, Math.max(1, limit)))
      .all()
  },

  async consume(
    db: Database,
    input: { tokenHash: string; email: string; now: number }
  ): Promise<SignupInviteRow | undefined> {
    const rows = await db
      .update(signupInvites)
      .set({ usedAt: input.now })
      .where(
        and(
          eq(signupInvites.tokenHash, input.tokenHash),
          eq(signupInvites.email, input.email),
          isNull(signupInvites.usedAt),
          eq(signupInvites.revoked, false),
          gt(signupInvites.expiresAt, input.now)
        )
      )
      .returning()
    return rows[0]
  },

  async setUsedBy(db: Database, id: string, userId: string): Promise<void> {
    await db
      .update(signupInvites)
      .set({ usedBy: userId })
      .where(and(eq(signupInvites.id, id), isNull(signupInvites.usedBy)))
  },

  // CAS-refresh a stale consume (usedAt stamped, no completing user) so a
  // retried signup can proceed; single-winner via the expected usedAt.
  async reconsume(
    db: Database,
    id: string,
    expectedUsedAt: number,
    now: number
  ): Promise<SignupInviteRow | undefined> {
    const rows = await db
      .update(signupInvites)
      .set({ usedAt: now })
      .where(
        and(
          eq(signupInvites.id, id),
          eq(signupInvites.usedAt, expectedUsedAt),
          isNull(signupInvites.usedBy),
          eq(signupInvites.revoked, false)
        )
      )
      .returning()
    return rows[0]
  },

  async revoke(db: Database, id: string, now: number): Promise<boolean> {
    const rows = await db
      .update(signupInvites)
      .set({ revoked: true, usedAt: now })
      .where(
        and(
          eq(signupInvites.id, id),
          isNull(signupInvites.usedAt),
          eq(signupInvites.revoked, false)
        )
      )
      .returning({ id: signupInvites.id })
    return rows.length > 0
  },
}
