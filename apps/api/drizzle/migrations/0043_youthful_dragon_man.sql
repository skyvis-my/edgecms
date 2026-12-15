CREATE INDEX `entries_collection_created_idx` ON `entries` (`collectionId`,`createdAt`);
--> statement-breakpoint
-- Phantom indexes present in migrated databases but absent from the drizzle
-- snapshot (entries_published_idx was resurrected by 0032 after 0029 dropped
-- it; webhooks_enabled_events_idx was never dropped). Dropping converges
-- migrated databases to the snapshot; the bidirectional drift test pins this.
DROP INDEX IF EXISTS "entries_published_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "webhooks_enabled_events_idx";
