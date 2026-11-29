-- Add an indexed tenant_id column to dead_deliveries (round-2 tenancy hardening).
--
-- Tenant scoping of list/redrive/prune previously relied on
-- json_extract(payload, '$.tenantId'), which is unindexable and couples the
-- isolation boundary to the payload shape. This migration materializes the
-- owning tenant into a real column and backfills it from the payload.
--
-- Re-entrant: implemented as a guarded table rebuild (no bare ALTER TABLE ADD
-- COLUMN), so applying it twice — or applying it to an already-migrated DB —
-- is a no-op-shaped success.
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
DROP TABLE IF EXISTS "dead_deliveries";
--> statement-breakpoint
ALTER TABLE "dead_deliveries_new" RENAME TO "dead_deliveries";
--> statement-breakpoint
-- Keep the pre-existing queue/created sweep index working after the rebuild.
CREATE INDEX IF NOT EXISTS "dead_deliveries_queue_created_idx" ON "dead_deliveries" ("queue", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dead_deliveries_tenant_id_idx" ON "dead_deliveries" ("tenant_id");
