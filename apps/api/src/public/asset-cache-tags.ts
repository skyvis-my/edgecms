/**
 * Cache-Tag helpers for the public asset serving path.
 *
 * Lives in its own leaf module because `public.service.ts` is replaced by a
 * stub in some test harnesses, while both the service and the controller need
 * to emit identical tags for the same asset.
 */

import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

/** Both segments are echoed into a response header and both come from the URL. */
const SAFE_TAG_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Tags for an asset response. `asset:{id}` is the purge handle for delete and
 * re-render; the variant tag allows narrowing without touching sibling sizes.
 * Unsafe (non-identifier) URL segments are dropped rather than reflected, and
 * the drop is loud: a response served `immutable` with no tag can never be
 * purged, so silence here would mean stale bytes with no operator signal.
 */
export function buildAssetCacheTags(assetId: string, variant?: string): string {
  if (!SAFE_TAG_SEGMENT.test(assetId)) {
    incrementMetric('asset_cache_tag_dropped_total', { segment: 'asset_id' })
    logger.warn('asset_cache_tag_dropped', { reason: 'unsafe_asset_id' })
    return ''
  }
  const tags = [`asset:${assetId}`]
  if (variant && !SAFE_TAG_SEGMENT.test(variant)) {
    incrementMetric('asset_cache_tag_dropped_total', { segment: 'variant' })
    logger.warn('asset_cache_tag_dropped', { assetId, reason: 'unsafe_variant_segment' })
  } else if (variant) {
    tags.push(`asset-variant:${assetId}:${variant}`)
  }
  return tags.join(',')
}
