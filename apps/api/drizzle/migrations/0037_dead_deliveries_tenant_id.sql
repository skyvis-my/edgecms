-- Add an indexed tenant_id column to dead_deliveries (round-2 tenancy hardening).
--
-- Tenant scoping of list/redrive/prune previously relied on
-- json_extract(payload, '$.tenantId'), which is unindexable and couples the
-- isolation boundary to the payload shape. This migration materializes the
-- owning tenant into a real column and backfills it from the payload.
--
-- RE-ENTRANCY — read this honestly, it is NOT unconditional convergence.
-- wrangler tracks migrations by FILENAME and re-applies an interrupted file in
-- full against a half-migrated database (see the header of
-- 0033_02_tenant_column_entry_versions.sql for the recording procedure). SQLite
-- has no conditional DDL and no atomic table swap, so re-runnability here comes
-- from the ORDER of the steps, not from IF NOT EXISTS on each of them:
--
--   1..2  build "dead_deliveries_new" and copy into it. "id" is the PRIMARY KEY
--         and the copy is INSERT OR IGNORE, so a resumed run re-copies without
--         duplicating; tenant_id is re-derived from the payload, which is stable
--         across the rebuild. The live table is untouched until step 7.
--   3..4  release the two index NAMES held by the old table. SQLite index names
--         are global, so without this a re-run's CREATE ... IF NOT EXISTS would
--         match the OLD table's index and silently skip, leaving the rebuilt
--         table unindexed.
--   5..6  build both indexes on "dead_deliveries_new" BEFORE the swap, so the
--         name "dead_deliveries" never exists without its indexes.
--   7..8  drop the old table, then rename LAST.
--
-- Every interruption point converges on a plain re-run EXCEPT the one between
-- step 7 and step 8: "dead_deliveries" is gone, the finished rows sit in
-- "dead_deliveries_new", and a re-run dies back at step 2 (`no such table:
-- dead_deliveries`). Recovery is lossless and is one statement — the indexes are
-- already on the new table and follow the rename — after which the file must be
-- recorded as applied instead of re-run:
--   ALTER TABLE "dead_deliveries_new" RENAME TO "dead_deliveries";
--   INSERT INTO d1_migrations (name) VALUES ('0037_dead_deliveries_tenant_id.sql');
-- src/tests/database/migration-reentry.test.ts asserts every cut point above and
-- that this statement reaches the same end state as an uninterrupted run.
CREATE TABLE IF NOT EXISTS "dead_deliveries_new" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "queue" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "error" TEXT,
  "attempts" INTEGER,
  "created_at" INTEGER NOT NULL,
  "tenant_id" TEXT
);
--> statement-breakpoint
INSERT OR IGNORE INTO "dead_deliveries_new" ("id", "queue", "payload", "error", "attempts", "created_at", "tenant_id")
SELECT
  "id",
  "queue",
  "payload",
  "error",
  "attempts",
  "created_at",
  -- Derive from the payload (the trusted source; the production writer uses
  -- exactly this derivation). json_extract returns NULL when absent, so the
  -- statement is valid against both the pre-0037 shape (no tenant_id column)
  -- and re-runs on an already-migrated table.
  json_extract("payload", '$.tenantId')
FROM "dead_deliveries";
--> statement-breakpoint
DROP INDEX IF EXISTS "dead_deliveries_queue_created_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "dead_deliveries_tenant_id_idx";
--> statement-breakpoint
-- Keep the pre-existing queue/created sweep index working after the rebuild.
-- Built on "dead_deliveries_new" (see header): plain CREATE, no IF NOT EXISTS,
-- because the DROP INDEX lines above already freed these names.
CREATE INDEX "dead_deliveries_queue_created_idx" ON "dead_deliveries_new" ("queue", "created_at");
--> statement-breakpoint
CREATE INDEX "dead_deliveries_tenant_id_idx" ON "dead_deliveries_new" ("tenant_id");
--> statement-breakpoint
DROP TABLE IF EXISTS "dead_deliveries";
--> statement-breakpoint
ALTER TABLE "dead_deliveries_new" RENAME TO "dead_deliveries";
