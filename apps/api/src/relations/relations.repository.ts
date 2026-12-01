import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'

/** Row type inferred from the relations table. */
export type RelationRow = typeof relations.$inferSelect

/** Insert type inferred from the relations table. */
export type RelationInsert = typeof relations.$inferInsert

/**
 * Fail-closed tenant scope for EVERY operation in this module, reads included.
 *
 * Used to guard only the two destructive methods, which left the five reads using the
 * sibling `if (tenantId) conditions.push(...)` idiom instead: a falsy scope silently
 * omitted the predicate and the query spanned all tenants, so reads and deletes in the
 * same file disagreed about what "no tenant" means. R8-λ2 routes all seven through here.
 *
 * Callers that legitimately operate on the global scope must pass `"global"` explicitly
 * (same contract as `entries.repository` / `collections.repository`, which use an
 * identically-behaving local helper under the name `resolveTenantScope`; this module
 * already depended on `requireTenantScope`, so no third convention is introduced).
 */
function requireTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

/**
 * Hard ceiling on the distinct SOURCE entries `findBySourceEntries` will read.
 *
 * Exported because it is a TRUNCATION boundary, not an implementation detail: sources
 * past it receive zero relation reads, so their relation fields keep the stored ids and
 * are indistinguishable from "this entry has no relations". `relations.resolver` charges
 * statements against the same number and marks the payload truncated when it drops
 * sources — it reads the value through `relationsRepository.limits` (see below) so the
 * two can never drift apart in production.
 */
export const RELATION_SOURCE_MAX_IDS = 100

/** Relations read per source, matching the per-source `.limit()` below. */
export const RELATION_ROWS_MAX_PER_SOURCE = 100

/**
 * Reported once per `findBySourceEntries` call in which at least one source hit
 * `RELATION_ROWS_MAX_PER_SOURCE`.
 *
 * `sourcesAtRowCap` is a count of SOURCES, not of rows: the read is bounded at `cap + 1`
 * rows, so a flagged source definitely lost AT LEAST one row but the true number is not
 * known without an unbounded `count(*)`. Claiming an exact row count here would be a
 * fabricated number, which is worse than an honest lower bound.
 */
export type RelationRowCapSignal = {
  sourcesAtRowCap: number
  maxRowsPerSource: number
}

/** Observer `relations.resolver` passes so the cap it cannot re-derive is still reported. */
export type RelationRowCapObserver = (signal: RelationRowCapSignal) => void

/**
 * Data access layer for the relations table.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const relationsRepository = {
  /**
   * The caps this module applies, mirrored ON THE OBJECT next to the named exports.
   *
   * `relations.resolver` needs both numbers, but several test files stub this module with a
   * PARTIAL factory (`vi.mock('./relations.repository', () => ({ relationsRepository: {...} }))`,
   * e.g. `relations.resolver.batch-cap.test.ts:7`, `tests/relations/relations.resolver.test.ts:17`).
   * A *named* import of a value such a factory omits is a module-load SyntaxError under Bun, and a
   * `import * as` namespace import silently resolves to the UNMOCKED module, so neither is usable
   * as the seam. The resolver therefore reads `relationsRepository.limits?.x` — the exported
   * constant itself in every real frame — with the same literal as a defensive default for
   * stubbed frames, where the query that enforces the cap is faked anyway.
   */
  limits: {
    sourceMaxIds: RELATION_SOURCE_MAX_IDS,
    rowsPerSourceMax: RELATION_ROWS_MAX_PER_SOURCE,
  },

  /** Create a new relation link. */
  async link(db: Database, data: RelationInsert): Promise<RelationRow> {
    const rows = await db.insert(relations).values(data).returning()
    if (!rows[0]) {
      throw new Error('Failed to create relation')
    }
    return rows[0]
  },

  /** Delete a relation by its primary key, always scoped to a tenant. */
  async unlink(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .delete(relations)
      .where(and(eq(relations.id, id), eq(relations.tenantId, tenantScope)))
      .returning({ id: relations.id })
    return rows.length > 0
  },

  /** Delete a relation by source entry, target entry, and field name, always scoped to a tenant. */
  async unlinkByEntries(
    db: Database,
    sourceEntryId: string,
    targetEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<boolean> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .delete(relations)
      .where(
        and(
          eq(relations.sourceEntryId, sourceEntryId),
          eq(relations.targetEntryId, targetEntryId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .returning({ id: relations.id })
    return rows.length > 0
  },

  /**
   * Find all relations where the given entry is the source, optionally filtered by field.
   *
   * Tenant-scoped (fail-closed) and capped at `RELATION_ROWS_MAX_PER_SOURCE`. The cap is
   * NOT reported on this method: it has no populate-budget caller (`relations.service`
   * -> `GET /api/relations/:entryId` only). Truncation there is a documented residual.
   */
  async findBySourceEntry(
    db: Database,
    sourceEntryId: string,
    fieldName?: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const tenantScope = requireTenantScope(tenantId)
    const conditions = [eq(relations.sourceEntryId, sourceEntryId)]
    if (fieldName) {
      conditions.push(eq(relations.fieldName, fieldName))
    }
    conditions.push(eq(relations.tenantId, tenantScope))
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(RELATION_ROWS_MAX_PER_SOURCE)
  },

  /**
   * Find all relations where source entry is in the given list of IDs, optionally filtered by field.
   *
   * Queries are partitioned PER SOURCE so a shared LIMIT can never starve
   * later entries: each source gets its own bounded query (RELATION_ROWS_MAX_PER_SOURCE
   * relations, ordered by `(sortOrder, id)`). Sources are capped at RELATION_SOURCE_MAX_IDS
   * and queries run with bounded concurrency (8), so the total stays bounded at
   * 100 sources x (100 kept + 1 sentinel) rows read and 10,000 rows returned. Results are
   * concatenated in source order; per-source sortOrder is preserved (the resolver groups
   * by source anyway).
   *
   * TWO truncation channels live here and both must be observable:
   *
   * 1. SOURCES past `RELATION_SOURCE_MAX_IDS` receive zero relation reads. The cap is
   *    applied to a list the RESOLVER chose, so the resolver reports it
   *    (`relations.resolver.reportDroppedSources` -> `populate_source_cap_truncated`).
   * 2. ROWS past `RELATION_ROWS_MAX_PER_SOURCE` for a source that WAS read. Nothing above
   *    this call can see that, which is why it takes `onRowCap`: the flattened return
   *    value cannot distinguish "this source has 100 relations" from "this source has
   *    100,000". Detected by reading `cap + 1` rows and dropping the sentinel — the extra
   *    row costs one row of bandwidth and turns a silent cap into a reported one.
   *
   * The `(sortOrder, id)` tie-break is load-bearing, not cosmetic: `sortOrder` defaults to
   * 0 and the schema has no per-field sequence, so a source whose links share a sortOrder
   * would otherwise have a D1-dependent set of survivors that can change between two
   * requests for the same URL. `id` is the primary key, so the surviving window is a total
   * order and the same 100 rows come back every time.
   */
  async findBySourceEntries(
    db: Database,
    sourceEntryIds: string[],
    fieldNames?: string[],
    tenantId?: string,
    onRowCap?: RelationRowCapObserver
  ): Promise<RelationRow[]> {
    const tenantScope = requireTenantScope(tenantId)
    if (sourceEntryIds.length === 0) return []
    const cappedIds = [...new Set(sourceEntryIds)].slice(0, RELATION_SOURCE_MAX_IDS)
    if (cappedIds.length === 0) return []

    const querySource = async (
      sourceEntryId: string
    ): Promise<{ rows: RelationRow[]; overflowed: boolean }> => {
      const conditions = [eq(relations.sourceEntryId, sourceEntryId)]
      if (fieldNames && fieldNames.length > 0) {
        conditions.push(inArray(relations.fieldName, fieldNames))
      }
      conditions.push(eq(relations.tenantId, tenantScope))
      const rows = await db
        .select()
        .from(relations)
        .where(and(...conditions))
        .orderBy(relations.sortOrder, relations.id)
        .limit(RELATION_ROWS_MAX_PER_SOURCE + 1)
      if (rows.length > RELATION_ROWS_MAX_PER_SOURCE) {
        // Overflow is PROVEN by the sentinel's presence. A source with exactly
        // `RELATION_ROWS_MAX_PER_SOURCE` rows reads that many and is NOT flagged, so
        // the signal never fires on a complete payload.
        return { rows: rows.slice(0, RELATION_ROWS_MAX_PER_SOURCE), overflowed: true }
      }
      return { rows, overflowed: false }
    }

    const CONCURRENCY = 8
    const results: RelationRow[] = []
    let sourcesAtRowCap = 0
    for (let i = 0; i < cappedIds.length; i += CONCURRENCY) {
      const chunk = cappedIds.slice(i, i + CONCURRENCY)
      const rows = await Promise.all(chunk.map(querySource))
      for (const outcome of rows) {
        if (outcome.overflowed) sourcesAtRowCap++
        results.push(...outcome.rows)
      }
    }
    if (sourcesAtRowCap > 0 && onRowCap) {
      onRowCap({ sourcesAtRowCap, maxRowsPerSource: RELATION_ROWS_MAX_PER_SOURCE })
    }
    return results
  },

  /**
   * Find all relations where the given entry is the target (reverse lookup).
   *
   * DEAD CODE as of R8-λ2: `relations.service.getRelationsForTarget` is its only reference
   * and no route calls that. Fixed anyway so the module has one tenant convention.
   * `orderBy(sortOrder, id)` replaces no ordering at all, which makes the `.limit()` window
   * deterministic instead of engine-dependent.
   */
  async findByTargetEntry(
    db: Database,
    targetEntryId: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const tenantScope = requireTenantScope(tenantId)
    const conditions = [
      eq(relations.targetEntryId, targetEntryId),
      eq(relations.tenantId, tenantScope),
    ]
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(RELATION_ROWS_MAX_PER_SOURCE)
  },

  /**
   * Find relations for a specific source entry and field.
   *
   * DEAD CODE as of R8-λ2 (no production caller). Fail-closed like the rest of the module.
   */
  async findBySourceEntryAndField(
    db: Database,
    sourceEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const tenantScope = requireTenantScope(tenantId)
    const conditions = [
      eq(relations.sourceEntryId, sourceEntryId),
      eq(relations.fieldName, fieldName),
      eq(relations.tenantId, tenantScope),
    ]
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(RELATION_ROWS_MAX_PER_SOURCE)
  },

  /**
   * Count relations for a specific source entry and field (for cardinality checks).
   *
   * Uncapped by design (it returns a scalar, so there is no truncation to report) but it is
   * the fifth fail-open predicate, and it feeds the one-to-one cardinality gate in
   * `relations.service.link`: an unscoped count could refuse a legitimate link because a
   * DIFFERENT tenant already holds a one-to-one row for the same source+field.
   */
  async countBySourceEntryAndField(
    db: Database,
    sourceEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<number> {
    const tenantScope = requireTenantScope(tenantId)
    const conditions = [
      eq(relations.sourceEntryId, sourceEntryId),
      eq(relations.fieldName, fieldName),
      eq(relations.tenantId, tenantScope),
    ]
    const result = await db
      .select({ count: sql<number>`count(*)` })
      .from(relations)
      .where(and(...conditions))
    return result[0]?.count ?? 0
  },
}
