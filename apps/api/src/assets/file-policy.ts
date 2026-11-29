export const DEFAULT_ASSET_ALLOWED_MIME_TYPES: string[] = [
  'image/*',
  'application/pdf',
  'text/plain',
  'text/yaml',
  'text/csv',
  'application/json',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'audio/*',
  'video/*',
]

const SAFE_WILDCARD_MIME_TYPES = new Set(['image/*', 'audio/*', 'video/*'])

const DANGEROUS_MIME_TYPES = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'application/x-shellscript',
  'application/x-php',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/html',
  'text/javascript',
  'text/ecmascript',
  'text/xml',
])

const DANGEROUS_EXTENSIONS = new Set([
  'apk',
  'app',
  'asp',
  'aspx',
  'bat',
  'bash',
  'bin',
  'cjs',
  'cmd',
  'com',
  'dll',
  'dmg',
  'exe',
  'gadget',
  'hta',
  'htm',
  'html',
  'jar',
  'js',
  'jsp',
  'jsx',
  'mjs',
  'msi',
  'php',
  'pkg',
  'ps1',
  'scr',
  'sh',
  'svg',
  'ts',
  'tsx',
  'vbs',
  'war',
  'wasm',
  'wsf',
])

const MIME_BY_EXTENSION = new Map<string, string>([
  ['avif', 'image/avif'],
  ['csv', 'text/csv'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['gif', 'image/gif'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['json', 'application/json'],
  ['mov', 'video/quicktime'],
  ['mp3', 'audio/mpeg'],
  ['mp4', 'video/mp4'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['txt', 'text/plain'],
  ['wav', 'audio/wav'],
  ['webm', 'video/webm'],
  ['webp', 'image/webp'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['yaml', 'text/yaml'],
  ['yml', 'text/yaml'],
])

function getExtension(filename: string) {
  const basename = filename.split('/').pop() ?? filename
  const index = basename.lastIndexOf('.')
  return index >= 0 ? basename.slice(index + 1).toLowerCase() : ''
}

function normalizeMimeType(value: string) {
  // Strip parameters (e.g. `image/svg+xml;charset=utf-8`) BEFORE any policy
  // check so parameterized variants cannot evade exact-match blocklists.
  return (value.split(';')[0] ?? '').trim().toLowerCase()
}

/**
 * Server-side hard ceiling for media uploads. Tenant `mediaUploadMaxBytes`
 * settings may only LOWER the effective cap, never raise it past this value.
 */
export const MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING = 25 * 1024 * 1024

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.byteLength < offset + signature.length) return false
  return signature.every((byte, index) => bytes[offset + index] === byte)
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.byteLength < offset + length) return ''
  let out = ''
  for (let i = offset; i < offset + length; i++) out += String.fromCharCode(bytes[i] as number)
  return out
}

/**
 * Minimal magic-byte sniffer for the common raster image formats.
 * Returns the detected MIME type, or null when no known signature matches.
 */
export function sniffImageMimeType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  const gifHeader = asciiAt(bytes, 0, 6)
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return 'image/gif'
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') return 'image/webp'
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4)
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return null
}

const SNIFFABLE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

const IMAGE_MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
}

/**
 * True when the bytes are consistent with the declared image MIME type.
 * Unknown image subtypes (tiff, heic, jpg aliases aside) are REJECTED —
 * an unsniffable image/* declaration must not bypass content validation.
 * SVG is rejected earlier by the dangerous-type blocklist.
 */
export function imageContentMatchesMimeType(bytes: Uint8Array, mimeType: string): boolean {
  const normalized = normalizeMimeType(mimeType)
  const canonical = IMAGE_MIME_ALIASES[normalized] ?? normalized
  if (!canonical.startsWith('image/')) return true
  if (!SNIFFABLE_IMAGE_MIME_TYPES.has(canonical)) return false
  return sniffImageMimeType(bytes) === canonical
}

export function inferAssetMimeType(filename: string): string | undefined {
  const extension = getExtension(filename)
  return MIME_BY_EXTENSION.get(extension)
}

export function resolveAssetMimeType(filename: string, mimeType: string): string {
  const normalized = normalizeMimeType(mimeType)
  if (normalized && normalized !== 'application/octet-stream') return normalized
  return inferAssetMimeType(filename) ?? normalized
}

export function normalizeAllowedAssetMimeTypes(input: string[] | undefined): string[] {
  const source = input && input.length > 0 ? input : [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
  return [
    ...new Set(
      source
        .map(normalizeMimeType)
        .filter((mimeType) => {
          if (!mimeType) return false
          if (DANGEROUS_MIME_TYPES.has(mimeType)) return false
          if (mimeType.endsWith('/*')) return SAFE_WILDCARD_MIME_TYPES.has(mimeType)
          return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mimeType)
        })
    ),
  ]
}

export function isDangerousAssetFile(filename: string, mimeType: string): boolean {
  const resolvedMimeType = resolveAssetMimeType(filename, mimeType)
  return DANGEROUS_MIME_TYPES.has(resolvedMimeType) || DANGEROUS_EXTENSIONS.has(getExtension(filename))
}

export function isAllowedAssetMimeType(mimeType: string, allowedMimeTypes: string[]): boolean {
  const normalized = normalizeMimeType(mimeType)
  return allowedMimeTypes.some((allowed) => {
    if (allowed.endsWith('/*')) return normalized.startsWith(allowed.slice(0, -1))
    return allowed === normalized
  })
}
