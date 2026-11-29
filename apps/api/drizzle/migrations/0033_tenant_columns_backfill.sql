-- Tenant columns for entries / entry_versions / cache_tags (wave 20261129, item 4).
-- Isolation previously depended on joining collections; these nullable
-- tenant_id columns let queries filter directly. Nullable by design: rows
-- beyond the bounded backfill window stay NULL and are filled by application
-- writes (repos are being made fail-closed by the app-layer wave).
--
-- Backfill is BOUNDED: 20 batches x 500 rows per table, each batch a single
-- UPDATE ... WHERE rowid IN (SELECT rowid ... LIMIT 500).
-- D1 assumptions: every statement stays far below the 100 KB SQL statement
-- limit and the 30 s per-query duration limit; each UPDATE writes <= 500 rows
-- (conservative vs D1 per-query write pricing/limits). entry_versions batches
-- run AFTER entries batches so they read already-backfilled tenant_id.
-- cache_tags has no FK to collections: tenant is derived from id-based tags
-- (collection:<id> / entry:<id>, see generateCacheTags); unmatched tags stay NULL.
-- Residual rows beyond 10000 per table remain NULL (documented, non-blocking).
--
-- RE-ENTRANCY (round-2 Finding 1, High). The three `ALTER TABLE ... ADD COLUMN` statements that
-- used to open this file now live in their own one-statement migrations, 0033_01 / 0033_02 /
-- 0033_03, which sort before this file. This file contains ONLY idempotent statements:
--   * every backfill UPDATE is guarded by `WHERE "tenant_id" IS NULL`, so re-running it after a
--     mid-file abort re-processes only whatever is still NULL and cannot corrupt a finished row;
--   * the three convergence UPDATEs are likewise `WHERE "tenant_id" IS NULL`;
--   * the indexes use `CREATE INDEX IF NOT EXISTS`.
-- Consequence: if any statement below fails (D1 per-query duration limit, aborted request), the
-- filename is not recorded in `d1_migrations` and the retry re-runs this file from the top and
-- converges — it no longer dies on `duplicate column name: tenant_id` and therefore no longer
-- blocks 0034 and every later migration on all future deploys.
--
-- Do NOT re-add an `ALTER TABLE ... ADD COLUMN` here, and do NOT add one to any multi-statement
-- file: SQLite has no conditional DDL, so an unguarded ALTER is only re-entrant when it is the
-- single statement in its own file.
--
-- Prerequisite: entries/entry_versions/cache_tags each have a tenant_id column (0033_01..0033_03).

-- entries: 20 batches
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entries" SET "tenant_id" = (SELECT "c"."tenantId" FROM "collections" "c" WHERE "c"."id" = "entries"."collectionId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entries" WHERE "tenant_id" IS NULL LIMIT 500);

-- entry_versions: 20 batches (reads entries.tenant_id backfilled above)
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "entry_versions" SET "tenant_id" = (SELECT "e"."tenant_id" FROM "entries" "e" WHERE "e"."id" = "entry_versions"."entryId") WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "entry_versions" WHERE "tenant_id" IS NULL LIMIT 500);

-- cache_tags: 20 batches (id-based tag join)
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);
UPDATE "cache_tags" SET "tenant_id" = COALESCE((SELECT "c"."tenantId" FROM "collections" "c" WHERE "cache_tags"."tag" = 'collection:' || "c"."id"), (SELECT "c"."tenantId" FROM "entries" "e" JOIN "collections" "c" ON "c"."id" = "e"."collectionId" WHERE "cache_tags"."tag" = 'entry:' || "e"."id")) WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid FROM "cache_tags" WHERE "tenant_id" IS NULL LIMIT 500);

-- Convergence: rows the joins can never match (locale:* tags, orphaned
-- collectionId references) would re-occupy every batch window forever and
-- starve later matchable rows. Assign them the explicit global scope so the
-- backfill terminates; operators can re-scope them later if needed.
UPDATE "entries" SET "tenant_id" = 'global' WHERE "tenant_id" IS NULL;
UPDATE "entry_versions" SET "tenant_id" = 'global' WHERE "tenant_id" IS NULL;
UPDATE "cache_tags" SET "tenant_id" = 'global' WHERE "tenant_id" IS NULL;

CREATE INDEX IF NOT EXISTS "entries_tenant_collection_idx" ON "entries" ("tenant_id", "collectionId");
CREATE INDEX IF NOT EXISTS "entry_versions_tenant_idx" ON "entry_versions" ("tenant_id");
CREATE INDEX IF NOT EXISTS "cache_tags_tenant_idx" ON "cache_tags" ("tenant_id");
