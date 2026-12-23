-- Dead-letter deliveries: durable record of queue messages that exhausted
-- retries (final shape; MAIN parity 0034+0037 combined for fresh forks).
CREATE TABLE IF NOT EXISTS "dead_deliveries" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "queue" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "error" TEXT,
  "attempts" INTEGER,
  "created_at" INTEGER NOT NULL,
  "tenant_id" TEXT
);
CREATE INDEX IF NOT EXISTS "dead_deliveries_queue_created_idx" ON "dead_deliveries" ("queue", "created_at");
CREATE INDEX IF NOT EXISTS "dead_deliveries_tenant_id_idx" ON "dead_deliveries" ("tenant_id");
