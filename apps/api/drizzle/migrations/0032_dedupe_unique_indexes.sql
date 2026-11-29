-- Corrective migration (wave 20261129, item 2): dedupe before UNIQUE indexes.
-- 0025_perf_and_atomic_indexes.sql and 0026_perf_index_fixes.sql created
-- UNIQUE indexes on populated tables WITHOUT deduping first; on any database
-- with pre-existing duplicates those files abort mid-file, leaving every
-- later index in the file uncreated.
--
-- This migration:
--   1. dedupes each conflict key, keeping the earliest row (MIN(rowid)),
--      mirroring the applied pattern in 0027_webhook_outbox.sql;
--   2. (re)creates every index from 0025/0026 with IF NOT EXISTS, using the
--      FINAL (post-0026) column lists, so a database where 0025/0026 aborted
--      converges to the intended index set.
--
-- OPERATIONAL NOTE: on an environment where 0025/0026 previously aborted,
-- `wrangler d1 migrations apply` retries 0025 first and fails again before
-- ever reaching this file. Apply this file manually there first:
--   wrangler d1 execute <db> --file drizzle/migrations/0032_dedupe_unique_indexes.sql
-- then re-run migrations apply. On databases where 0025/0026 applied cleanly
-- this file is an idempotent no-op (dedupe deletes nothing, IF NOT EXISTS).
--
-- ROUND-2 FINDING 2 (High) — data-loss caveat, read before trusting a green deploy:
-- Sections 1a/1b below were added because the `DELETE FROM "roles"` in section 1 used to run with no
-- re-parenting, and permissions.role_id cascades from roles (0021_add_rbac_tables.sql:17). Any
-- environment where THIS FILE ALREADY RAN therefore lost the custom grants attached to duplicate
-- role rows, and forward-only SQL cannot bring them back: applied migrations are tracked by
-- FILENAME (`SELECT name FROM d1_migrations`, .github/workflows/deploy-production.yml:68-85 and
-- wrangler's own getUnappliedMigrations), so editing this file does not schedule a re-apply there.
-- Recovering those grants needs a D1 backup / point-in-time restore and is OWNER-GATED — do not try
-- to do it from a migration. This edit protects and repairs only environments where 0032 is pending.
--
-- The OPERATIONAL NOTE above is also why 1a/1b must stay replay-safe: `wrangler d1 execute --file`
-- runs a file WITHOUT recording it in d1_migrations, so migrations apply runs it a second time.
-- After the roles DELETE there are no loser role ids, so 1a matches zero rows and 1b matches zero
-- rows; the replay is a no-op.

-- ---------------------------------------------------------------------------
-- 1. Dedupe (keep MIN(rowid) per conflict key)
-- ---------------------------------------------------------------------------
DELETE FROM "account" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "account" GROUP BY "providerId", "accountId");
DELETE FROM "schema_snapshots" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "schema_snapshots" GROUP BY "tenant_id", "schema_version");

-- 1a. Re-parent RBAC grants BEFORE dropping duplicate roles (round-2 Finding 2, High).
-- 0021_add_rbac_tables.sql:17 declares
--   permissions.role_id text NOT NULL REFERENCES roles(id) ON DELETE CASCADE
-- and D1 runs with foreign_keys ON, so the bare `DELETE FROM "roles"` below did not merge a
-- duplicate role's grants into the survivor — it destroyed them. Re-point the grants at the group
-- survivor first, then collapse the pairs the merge duplicated.
-- Group key is ("tenant_id", "name") and survivor is MIN(rowid) — identical to the DELETE below, so
-- every re-parented grant lands on the row that survives.
-- Written as correlated subqueries rather than `UPDATE ... FROM` so it runs on every SQLite in the
-- test harnesses, not just >= 3.33.
-- Re-entrant: once the roles DELETE has run there are no loser role ids left, so both statements
-- below match zero rows on a replay.
UPDATE "permissions" SET "role_id" = (
  SELECT "k"."id" FROM "roles" AS "l"
  JOIN "roles" AS "k" ON "k"."tenant_id" = "l"."tenant_id" AND "k"."name" = "l"."name"
   AND "k"."rowid" = (SELECT MIN("g"."rowid") FROM "roles" AS "g"
                      WHERE "g"."tenant_id" = "l"."tenant_id" AND "g"."name" = "l"."name")
  WHERE "l"."id" = "permissions"."role_id"
)
WHERE "permissions"."role_id" IN (
  SELECT "l2"."id" FROM "roles" AS "l2"
  WHERE "l2"."rowid" <> (SELECT MIN("g2"."rowid") FROM "roles" AS "g2"
                         WHERE "g2"."tenant_id" = "l2"."tenant_id" AND "g2"."name" = "l2"."name")
);

-- 1b. Collapse grants the merge duplicated. There is no UNIQUE index on permissions (only the
-- non-unique permissions_role_id_idx), so nothing errors without this — but a survivor holding the
-- same (subject, action, conditions) twice would double-feed the ability builder and would violate
-- a unique index the moment one is added. Keeps the earliest grant per key, same rule as everywhere
-- else in this file.
-- The role scope is repeated in the outer WHERE on purpose. Writing this as
-- `WHERE rowid NOT IN (SELECT MIN(rowid) FROM permissions WHERE <scope> GROUP BY ...)` would delete
-- EVERY permission row outside the scope: the subquery yields no rows for them, so NOT IN is true.
-- That exact mistake was caught by the replay test, so the outer scope is load-bearing — do not
-- "simplify" it away.
DELETE FROM "permissions"
 WHERE "role_id" IN (
   SELECT "k"."id" FROM "roles" AS "k"
   WHERE "k"."rowid" IN (SELECT MIN("g3"."rowid") FROM "roles" AS "g3"
                         GROUP BY "g3"."tenant_id", "g3"."name" HAVING COUNT(*) > 1)
 )
 AND rowid NOT IN (
   SELECT MIN("p"."rowid") FROM "permissions" AS "p"
   WHERE "p"."role_id" IN (
     SELECT "k2"."id" FROM "roles" AS "k2"
     WHERE "k2"."rowid" IN (SELECT MIN("g4"."rowid") FROM "roles" AS "g4"
                            GROUP BY "g4"."tenant_id", "g4"."name" HAVING COUNT(*) > 1)
   )
   GROUP BY "p"."role_id", "p"."subject", "p"."action", COALESCE("p"."conditions", '')
 );

DELETE FROM "roles" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "roles" GROUP BY "tenant_id", "name");
-- Partial unique: only one-to-one rows participate in the conflict key.
DELETE FROM "relations" WHERE "relationType" = 'one-to-one' AND rowid NOT IN (SELECT MIN(rowid) FROM "relations" WHERE "relationType" = 'one-to-one' GROUP BY "sourceEntryId", "fieldName");
DELETE FROM "asset_variants" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "asset_variants" GROUP BY "asset_id", "variant", "format");
-- cache_tags: one row per (tag, snapshotKey). Compatible with the cache
-- writer (storeCacheTags deletes all rows for a snapshotKey before inserting
-- distinct generated tags), including base-key snapshot keys.
DELETE FROM "cache_tags" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "cache_tags" GROUP BY "tag", "snapshotKey");

-- ---------------------------------------------------------------------------
-- 2. Converge redundant-index drops from 0026 (no-ops if already applied)
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS "entries_status_idx";
DROP INDEX IF EXISTS "webhooks_tenant_enabled_events_idx";
DROP INDEX IF EXISTS "assets_tenant_created_at_idx";
DROP INDEX IF EXISTS "verification_identifier_idx";
DROP INDEX IF EXISTS "webhook_deliveries_status_idx";
DROP INDEX IF EXISTS "webhook_deliveries_next_retry_at_idx";

-- ---------------------------------------------------------------------------
-- 3. (Re)create final index set from 0025/0026
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS "relations_source_field_idx" ON "relations" ("sourceEntryId", "fieldName", "sortOrder");
CREATE INDEX IF NOT EXISTS "relations_source_collection_idx" ON "relations" ("sourceCollectionId");
CREATE INDEX IF NOT EXISTS "relations_target_collection_idx" ON "relations" ("targetCollectionId");
CREATE INDEX IF NOT EXISTS "entries_collection_status_created_idx" ON "entries" ("collectionId", "status", "createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "account_provider_account_unique" ON "account" ("providerId", "accountId");
CREATE INDEX IF NOT EXISTS "ai_import_sources_batch_tenant_idx" ON "ai_import_sources" ("batch_id", "tenant_id", "created_at");
CREATE INDEX IF NOT EXISTS "ai_suggestion_sets_batch_tenant_idx" ON "ai_suggestion_sets" ("batch_id", "tenant_id", "created_at");
DROP INDEX IF EXISTS "ai_suggestions_set_tenant_idx";
CREATE INDEX IF NOT EXISTS "ai_suggestions_set_tenant_idx" ON "ai_suggestions" ("suggestion_set_id", "tenant_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "ai_tool_invocations_batch_tenant_idx" ON "ai_tool_invocations" ("batch_id", "tenant_id");
CREATE UNIQUE INDEX IF NOT EXISTS "schema_snapshots_tenant_version_unique" ON "schema_snapshots" ("tenant_id", "schema_version");
CREATE INDEX IF NOT EXISTS "change_log_command_id_idx" ON "change_log" ("commandId");
CREATE UNIQUE INDEX IF NOT EXISTS "roles_tenant_name_unique" ON "roles" ("tenant_id", "name");
CREATE INDEX IF NOT EXISTS "webhook_deliveries_webhook_created_idx" ON "webhook_deliveries" ("webhook_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "relations_one_to_one_unique" ON "relations" ("sourceEntryId", "fieldName") WHERE "relationType" = 'one-to-one';
CREATE INDEX IF NOT EXISTS "entries_collection_publish_idx" ON "entries" ("collectionId", "publish_at");
CREATE INDEX IF NOT EXISTS "entries_collection_unpublish_idx" ON "entries" ("collectionId", "unpublish_at");
CREATE INDEX IF NOT EXISTS "entries_collection_updated_idx" ON "entries" ("collectionId", "updatedAt");
CREATE INDEX IF NOT EXISTS "entries_published_idx" ON "entries" ("id") WHERE "status" = 'published';
CREATE INDEX IF NOT EXISTS "webhooks_tenant_enabled_idx" ON "webhooks" ("tenant_id", "enabled");
CREATE INDEX IF NOT EXISTS "webhooks_tenant_created_idx" ON "webhooks" ("tenant_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "asset_variants_asset_variant_format_unique" ON "asset_variants" ("asset_id", "variant", "format");
CREATE INDEX IF NOT EXISTS "verification_identifier_value_idx" ON "verification" ("identifier", "value");
CREATE INDEX IF NOT EXISTS "webhook_deliveries_status_retry_idx" ON "webhook_deliveries" ("status", "next_retry_at");

-- cache_tags (tag, snapshotKey): upgrade the non-unique 0025 index to UNIQUE
-- now that duplicates are gone (drop+recreate under the same name).
DROP INDEX IF EXISTS "cache_tags_tag_snapshot_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "cache_tags_tag_snapshot_idx" ON "cache_tags" ("tag", "snapshotKey");