export type VariantName = string

/**
 * Allowlist for client-supplied variant names: lowercase alphanumeric with
 * internal hyphens only. Blocks path traversal (`../`, `/`), dots, and any
 * character that could escape the `variants/` key prefix.
 */
const VARIANT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * Allowlist for variant format extensions. Each value maps to a safe raster
 * image subtype (or `original`); notably excludes `svg+xml`, `html`, and
 * anything script-renderable.
 */
export const ALLOWED_VARIANT_FORMATS: ReadonlySet<string> = new Set([
  'original',
  'avif',
  'webp',
  'png',
  'jpeg',
  'jpg',
  'gif',
])

/** Fallback object name for a blank upload, matching the multipart convention. */
const FALLBACK_OBJECT_NAME = 'upload.bin'

export function buildOriginalKey(
  tenantId: string | undefined,
  assetId: string,
  filename: string
): string {
  // A blank name must not produce a key ending in `/original/`: that object is
  // unreachable by the serving path and unrecoverable by prefix GC.
  const safeName = filename.trim().replace(/[^a-zA-Z0-9._-]/g, '-') || FALLBACK_OBJECT_NAME
  return tenantId
    ? `tenants/${tenantId}/assets/${assetId}/original/${safeName}`
    : `assets/${assetId}/original/${safeName}`
}

export function buildVariantKey(
  tenantId: string | undefined,
  assetId: string,
  variant: VariantName,
  format: string
): string {
  if (!VARIANT_NAME_PATTERN.test(variant)) {
    throw new Error(`Invalid asset variant name: ${variant}`)
  }
  const normalizedFormat = format.trim().toLowerCase()
  if (!ALLOWED_VARIANT_FORMATS.has(normalizedFormat)) {
    throw new Error(`Invalid asset variant format: ${format}`)
  }
  return tenantId
    ? `tenants/${tenantId}/assets/${assetId}/variants/${variant}.${normalizedFormat}`
    : `assets/${assetId}/variants/${variant}.${normalizedFormat}`
}
