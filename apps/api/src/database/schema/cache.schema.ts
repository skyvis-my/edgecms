import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * Cache tags table — maps cache tags to snapshot keys for cache invalidation.
 *
 * This table enables tag-based cache invalidation. When content changes,
 * all snapshots associated with a tag (e.g., 'collection:articles', 'entry:abc123')
 * can be identified and invalidated from KV storage.
 *
 * A single snapshot may have multiple tags (e.g., a list snapshot has both
 * collection and locale tags).
 */
export const cacheTags = sqliteTable(
  'cache_tags',
  {
    /** UUID primary key. */
    id: text('id').primaryKey(),
    /**
     * Tag string used for cache invalidation.
     * Examples: 'collection:articles', 'entry:abc123', 'locale:en'
     */
    tag: text('tag').notNull(),
    /**
     * KV key of the snapshot this tag is associated with.
     * Example: 'snapshot:articles:en:list'
     */
    snapshotKey: text('snapshotKey').notNull(),
    /** ISO 8601 timestamp. */
    createdAt: text('createdAt').notNull(),
    /**
     * Denormalized tenant scope, derived from id-based tags
     * (collection:<id> / entry:<id>) by the 0033 bounded backfill.
     * Nullable: unmatched tags and rows beyond the backfill window stay NULL.
     */
    tenantId: text('tenant_id'),
  },
  (table) => [
    // UNIQUE covering index for finding all snapshots with a given tag (for
    // invalidation). Upgraded from non-unique by 0032 after deduping
    // (tag, snapshotKey); compatible with storeCacheTags' delete-then-insert
    // per snapshotKey and with base-key snapshot keys.
    uniqueIndex('cache_tags_tag_snapshot_idx').on(table.tag, table.snapshotKey),
    // Index for finding all tags associated with a snapshot key (for updates)
    index('cache_tags_snapshot_key_idx').on(table.snapshotKey),
    // Direct tenant filtering (0033).
    index('cache_tags_tenant_idx').on(table.tenantId),
    // Age-based prune in sweepCacheTags (cron). Without this the sweep full
    // scans cache_tags every 30 minutes (added by migration 0035).
    index('cache_tags_created_at_idx').on(table.createdAt),
  ]
)
