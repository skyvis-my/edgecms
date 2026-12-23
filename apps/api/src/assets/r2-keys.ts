export type VariantName = string

// R7 P1 (MAIN/SAAS parity): variant names/formats are client-supplied and
// land in object keys + served Content-Type (`image/${format}`), so both
// are allowlisted — an unvalidated format like `svg+xml` or `html` would
// otherwise store attacker bytes under a script-capable public content
// type on the immutable public origin.
const VARIANT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export const ALLOWED_VARIANT_FORMATS: ReadonlySet<string> = new Set([
  'original',
  'orig',
  'bin',
  'avif',
  'webp',
  'png',
  'jpeg',
  'jpg',
  'gif',
])

const FALLBACK_OBJECT_NAME = 'upload.bin'

export function buildOriginalKey(
  tenantId: string | undefined,
  assetId: string,
  filename: string
): string {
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
