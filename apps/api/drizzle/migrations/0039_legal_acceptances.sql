-- Record ToS / privacy / DPA acceptances per user+version (parity with SAAS 0040).
-- Additive only. Hand-written like 0026-0038: this repo's journal stops at idx 25
-- and migrations are applied by directory scan, so `db:generate` is not safe here.
CREATE TABLE IF NOT EXISTS `legal_acceptances` (
  `id` text PRIMARY KEY NOT NULL,
  `userId` text NOT NULL,
  `document` text NOT NULL,
  `version` text NOT NULL,
  `acceptedAt` text NOT NULL,
  `ipAddress` text,
  `userAgent` text,
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `legal_acceptances_user_document_version_unique`
  ON `legal_acceptances` (`userId`, `document`, `version`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `legal_acceptances_user_id_idx` ON `legal_acceptances` (`userId`);
