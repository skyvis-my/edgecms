-- Dead-letter deliveries (wave 20261129, item 5).
-- Durable record of queue messages that exhausted retries. The jobs agent
-- writes here via raw SQL with exactly these columns; created_at is INTEGER
-- epoch millis (unlike the ISO-text timestamps elsewhere).
CREATE TABLE IF NOT EXISTS "dead_deliveries" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "queue" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "error" TEXT,
  "attempts" INTEGER,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "dead_deliveries_queue_created_idx" ON "dead_deliveries" ("queue", "created_at");