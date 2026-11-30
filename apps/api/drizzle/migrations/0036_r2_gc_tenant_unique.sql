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
-- SQLite cannot drop a column constraint in place, so this is a table rebuild.
--
-- RE-ENTRANCY — read this honestly, it is NOT unconditional convergence.
-- wrangler tracks migrations by FILENAME and an interrupted file is re-applied
-- in full against a half-migrated database (see the header of
-- 0033_02_tenant_column_entry_versions.sql for the recording procedure). SQLite
-- has no conditional DDL and no atomic table swap, so what makes this file
-- re-runnable is the ORDER of its steps, not IF NOT EXISTS on each of them:
--
--   1..2  build "r2_gc_outbox_new" and copy into it  -> id is the PRIMARY KEY and
--         the copy is INSERT OR IGNORE, so a resumed run re-copies without
--         duplicating; the old table is untouched until step 6.
--   3..4  release the two index NAMES held by the old table. SQLite index names
--         are global: skipping this and using CREATE ... IF NOT EXISTS would make
--         a re-run silently SKIP step 5 and leave the rebuilt table with no
--         unique index at all.
--   5..6  build both indexes on "r2_gc_outbox_new" BEFORE the swap, so the name
--         "r2_gc_outbox" never exists without its indexes.
--   7..8  drop the old table, then rename LAST.
--
-- Every interruption point converges on a re-run EXCEPT the one between step 7
-- and step 8, where "r2_gc_outbox" is gone and the finished rows sit in
-- "r2_gc_outbox_new". A re-run then dies at step 2 (`no such table:
-- r2_gc_outbox`) and cannot self-repair. Recovery is lossless and takes one
-- statement — the indexes are already on the new table and follow the rename —
-- after which the file must be recorded as applied rather than re-run:
--   ALTER TABLE "r2_gc_outbox_new" RENAME TO "r2_gc_outbox";
--   INSERT INTO d1_migrations (name) VALUES ('0036_r2_gc_tenant_unique.sql');
-- Prove-before-applying on a copy: src/tests/database/migration-reentry.test.ts
-- asserts every cut point converges and that the statement above repairs this one.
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

-- Tenant-scoped uniqueness: (tenant_id, object_key) is the dedup unit for
-- enqueueKeys' onConflictDoNothing. Named CREATE UNIQUE INDEX (see header)
-- so drift detection and PRAGMA index_list can see it by name.
DROP INDEX IF EXISTS "r2_gc_outbox_tenant_object_unique";

DROP INDEX IF EXISTS "r2_gc_outbox_status_next_attempt_idx";

-- Built on "r2_gc_outbox_new" (not after the rename) so the swapped-in table is
-- indexed the instant it takes the live name. Plain CREATE, no IF NOT EXISTS:
-- the DROP INDEX lines above free the names, so silently skipping is impossible.
CREATE UNIQUE INDEX "r2_gc_outbox_tenant_object_unique"
  ON "r2_gc_outbox_new" ("tenant_id", "object_key");

-- Recreate the hot-path index (claimPending: status + due time, oldest first).
CREATE INDEX "r2_gc_outbox_status_next_attempt_idx"
  ON "r2_gc_outbox_new" ("status", "next_attempt_at");

DROP TABLE IF EXISTS "r2_gc_outbox";

ALTER TABLE "r2_gc_outbox_new" RENAME TO "r2_gc_outbox";
