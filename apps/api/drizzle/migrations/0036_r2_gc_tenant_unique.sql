-- 0036: r2_gc_outbox tenant-scoped uniqueness (cross-tenant GC defect fix).
--
-- 0030 declared "object_key" TEXT NOT NULL UNIQUE (a COLUMN-level constraint).
-- Keys are tenant-prefixed by construction (r2-keys.ts), but a collision —
-- legacy unprefixed keys, key reuse across tenants, or a future key-scheme
-- change — made onConflictDoNothing({ target: object_key }) silently DROP the
-- second tenant's GC row, and object-key-only updates could mark another
-- tenant's row. Replace it with a NAMED UNIQUE INDEX on (tenant_id, object_key)
-- matching uniqueIndex('r2_gc_outbox_tenant_object_unique') in
-- src/database/schema/assets.schema.ts. Named index (not a table-level
-- CONSTRAINT) on purpose: a table constraint materializes only as an
-- sqlite_autoindex_* row, invisible to PRAGMA index_list by name and to the
-- schema-drift guard; an explicit index is visible to both.
--
-- SQLite cannot drop a column constraint in place, so this is a guarded
-- table rebuild. RE-ENTRANT: every step is IF NOT EXISTS / INSERT OR IGNORE /
-- IF EXISTS, so partial or repeated application converges to the final shape.
-- Never a bare ALTER TABLE ADD COLUMN.

CREATE TABLE IF NOT EXISTS "r2_gc_outbox_new" (
  "id" TEXT PRIMARY KEY,
  "tenant_id" TEXT NOT NULL DEFAULT 'global',
  "object_key" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TEXT,
  "created_at" TEXT NOT NULL
);

INSERT OR IGNORE INTO "r2_gc_outbox_new"
  ("id", "tenant_id", "object_key", "status", "attempts", "next_attempt_at", "created_at")
SELECT
  "id", "tenant_id", "object_key", "status", "attempts", "next_attempt_at", "created_at"
FROM "r2_gc_outbox";

DROP TABLE IF EXISTS "r2_gc_outbox";

ALTER TABLE "r2_gc_outbox_new" RENAME TO "r2_gc_outbox";

-- Tenant-scoped uniqueness: (tenant_id, object_key) is the dedup unit for
-- enqueueKeys' onConflictDoNothing. Named CREATE UNIQUE INDEX (see header)
-- so drift detection and PRAGMA index_list can see it by name.
CREATE UNIQUE INDEX IF NOT EXISTS "r2_gc_outbox_tenant_object_unique"
  ON "r2_gc_outbox" ("tenant_id", "object_key");

-- Recreate the hot-path index (claimPending: status + due time, oldest first).
CREATE INDEX IF NOT EXISTS "r2_gc_outbox_status_next_attempt_idx"
  ON "r2_gc_outbox" ("status", "next_attempt_at");
