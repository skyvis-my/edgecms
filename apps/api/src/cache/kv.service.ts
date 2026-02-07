/**
 * KV Service — Handles versioned snapshot storage in Cloudflare KV.
 *
 * This service provides an abstraction layer over KV for storing and invalidating
 * content snapshots. It uses a versioned key scheme to enable cache invalidation
 * without physically deleting keys — incrementing the version makes old keys stale.
 *
 * Key scheme:
 * - Base keys: `snapshot:{collectionSlug}:{locale}:list` and `snapshot:{collectionSlug}:{locale}:entry:{entrySlug}`
 * - Versioned keys: `v{version}:{baseKey}` — version increments on invalidation
 * - Version metadata: `version:{collectionSlug}:{locale}` stores current version counter
 *
 * Example flow:
 * 1. Store snapshot with key `v1:snapshot:articles:en:list`
 * 2. On invalidation, increment version for `articles:en` to 2
 * 3. Next read requests `v2:snapshot:articles:en:list` (old v1 key is now stale)
 * 4. KV eventually expires stale keys based on TTL
 */

/**
 * KV service interface for snapshot storage operations.
 */
export const kvService = {
  /**
   * Get the current version number for a collection + locale combination.
   *
   * If no version exists yet, returns 1 (the initial version).
   *
   * @param kv - KV namespace binding
   * @param collectionSlug - Collection slug
   * @param locale - Locale code
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns Current version number (defaults to 1)
   */
  async getCurrentVersion(
    kv: KVNamespace,
    collectionSlug: string,
    locale: string,
    tenantScope?: string
  ): Promise<number> {
    const versionKey = tenantScope
      ? `${tenantScope}:version:${collectionSlug}:${locale}`
      : `version:${collectionSlug}:${locale}`
    const versionStr = await kv.get(versionKey)
    return versionStr ? Number.parseInt(versionStr, 10) : 1
  },

  /**
   * Increment the version counter for a collection + locale combination.
   *
   * This invalidates all snapshots associated with this collection/locale by
   * making their versioned keys stale. The next read will request a higher version.
   *
   * @param kv - KV namespace binding
   * @param collectionSlug - Collection slug
   * @param locale - Locale code
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns The new version number after increment
   */
  async incrementVersion(
    kv: KVNamespace,
    collectionSlug: string,
    locale: string,
    tenantScope?: string
  ): Promise<number> {
    const currentVersion = await this.getCurrentVersion(kv, collectionSlug, locale, tenantScope)
    const newVersion = currentVersion + 1
    const versionKey = tenantScope
      ? `${tenantScope}:version:${collectionSlug}:${locale}`
      : `version:${collectionSlug}:${locale}`

    // Store the new version number (no TTL — version counters persist indefinitely)
    await kv.put(versionKey, newVersion.toString())
    return newVersion
  },

  /**
   * Generate a versioned key for a snapshot.
   *
   * Versioned keys follow the pattern: `v{version}:{baseKey}` (single-tenant)
   * or `{tenantScope}:v{version}:{baseKey}` (multi-tenant)
   *
   * @param baseKey - Base snapshot key (e.g., 'snapshot:articles:en:list')
   * @param version - Version number
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns Versioned key (e.g., 'v1:snapshot:articles:en:list' or 'acme:v1:snapshot:articles:en:list')
   */
  getVersionedKey(baseKey: string, version: number, tenantScope?: string): string {
    return tenantScope ? `${tenantScope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  },

  /**
   * Retrieve a snapshot from KV and parse it as JSON.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   * @returns Parsed JSON data, or null if not found
   */
  async getSnapshot(kv: KVNamespace, key: string): Promise<unknown | null> {
    const value = await kv.get(key)
    if (!value) {
      return null
    }

    try {
      return JSON.parse(value)
    } catch {
      console.error(`Failed to parse snapshot JSON for key: ${key}`)
      return null
    }
  },

  /**
   * Store a snapshot in KV with an optional TTL.
   *
   * Snapshots are serialized as JSON and stored with a TTL.
   * Stale snapshots (old versions) will expire naturally based on their TTL.
   *
   * The TTL should be computed dynamically based on pending publish/unpublish transitions
   * to ensure the cache expires before content changes. Use computeDynamicTTL from
   * @/scheduling/ttl.service to compute the appropriate TTL.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   * @param data - Snapshot data to serialize
   * @param ttl - Time-to-live in seconds (should be computed dynamically)
   */
  async putSnapshot(kv: KVNamespace, key: string, data: unknown, ttl: number): Promise<void> {
    // Clamp TTL between min (60s) and max (3600s) for safety
    const boundedTTL = Math.max(60, Math.min(ttl, 3600))
    const serialized = JSON.stringify(data)
    await kv.put(key, serialized, { expirationTtl: boundedTTL })
  },

  /**
   * Delete a snapshot from KV.
   *
   * Note: This is rarely needed since versioned invalidation makes keys stale
   * without deletion. Use this for hard cleanup scenarios only.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   */
  async deleteSnapshot(kv: KVNamespace, key: string): Promise<void> {
    await kv.delete(key)
  },
}
