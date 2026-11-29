-- Split out of 0033_tenant_columns_backfill.sql (round-2 Finding 1, High).
--
-- Single statement on purpose. See the header of 0033_01_tenant_column_entries.sql for the full
-- reasoning: SQLite cannot express `ADD COLUMN IF NOT EXISTS`, so re-entrancy is achieved by giving
-- each ALTER its own one-statement file, where the statement's atomicity guarantees that a failure
-- leaves the column absent (retry is clean) and success records the filename (never re-run).
--
-- cache_tags carries the UNIQUE index cache_tags_tag_snapshot_idx (created by
-- 0032_dedupe_unique_indexes.sql). Adding a nullable column with no default does not interact with
-- it, and the tenant_id index is created in 0033_tenant_columns_backfill.sql under
-- CREATE INDEX IF NOT EXISTS.
--
-- IF THIS FILE FAILS WITH `duplicate column name: tenant_id` the pre-split 0033 already ran here and
-- this is a no-op. Skip it without deleting the file:
--   wrangler d1 execute <db> --remote --command \
--     "INSERT INTO d1_migrations (name) VALUES ('0033_03_tenant_column_cache_tags.sql');"

ALTER TABLE "cache_tags" ADD COLUMN "tenant_id" TEXT;
