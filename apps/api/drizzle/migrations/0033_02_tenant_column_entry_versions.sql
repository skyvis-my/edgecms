-- Split out of 0033_tenant_columns_backfill.sql (round-2 Finding 1, High).
--
-- Single statement on purpose. See the header of 0033_01_tenant_column_entries.sql for the full
-- reasoning: SQLite cannot express `ADD COLUMN IF NOT EXISTS`, so re-entrancy is achieved by giving
-- each ALTER its own one-statement file, where the statement's atomicity guarantees that a failure
-- leaves the column absent (retry is clean) and success records the filename (never re-run).
--
-- Ordering: 0033_02 must run before 0033_tenant_columns_backfill.sql, whose entry_versions batches
-- read entries.tenant_id (added by 0033_01).
--
-- IF THIS FILE FAILS WITH `duplicate column name: tenant_id` the pre-split 0033 already ran here and
-- this is a no-op. Skip it without deleting the file:
--   wrangler d1 execute <db> --remote --command \
--     "INSERT INTO d1_migrations (name) VALUES ('0033_02_tenant_column_entry_versions.sql');"

ALTER TABLE "entry_versions" ADD COLUMN "tenant_id" TEXT;
