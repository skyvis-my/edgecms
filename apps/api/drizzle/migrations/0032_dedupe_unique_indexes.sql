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

-- ---------------------------------------------------------------------------
-- 1. Dedupe (keep MIN(rowid) per conflict key)
-- ---------------------------------------------------------------------------
DELETE FROM "account" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "account" GROUP BY "providerId", "accountId");
DELETE FROM "schema_snapshots" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "schema_snapshots" GROUP BY "tenant_id", "schema_version");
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