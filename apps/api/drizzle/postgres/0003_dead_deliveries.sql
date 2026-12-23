-- Dead-letter deliveries (parity with the D1 dead_deliveries table +
-- tenant_id column). Durable record of queue messages that exhausted
-- retries; created_at is epoch millis (unlike the ISO-text timestamps
-- elsewhere), hence bigint on Postgres.
CREATE TABLE IF NOT EXISTS "dead_deliveries" (
  "id" text PRIMARY KEY NOT NULL,
  "queue" text NOT NULL,
  "payload" text NOT NULL,
  "error" text,
  "attempts" integer,
  "created_at" bigint NOT NULL,
  "tenant_id" text
);
CREATE INDEX IF NOT EXISTS "dead_deliveries_queue_created_idx"
  ON "dead_deliveries" ("queue", "created_at");
CREATE INDEX IF NOT EXISTS "dead_deliveries_tenant_id_idx"
  ON "dead_deliveries" ("tenant_id");
