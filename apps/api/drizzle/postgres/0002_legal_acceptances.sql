-- Record ToS / privacy / DPA acceptances per user+version (parity with D1 0039).
CREATE TABLE IF NOT EXISTS "legal_acceptances" (
  "id" text PRIMARY KEY NOT NULL,
  "userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "document" text NOT NULL,
  "version" text NOT NULL,
  "acceptedAt" text NOT NULL,
  "ipAddress" text,
  "userAgent" text
);
CREATE UNIQUE INDEX IF NOT EXISTS "legal_acceptances_user_document_version_unique"
  ON "legal_acceptances" ("userId", "document", "version");
CREATE INDEX IF NOT EXISTS "legal_acceptances_user_id_idx" ON "legal_acceptances" ("userId");
