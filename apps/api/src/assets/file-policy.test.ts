import { describe, expect, it } from 'bun:test'
import {
  imageContentMatchesMimeType,
  isAllowedAssetMimeType,
  isDangerousAssetFile,
  normalizeAllowedAssetMimeTypes,
  resolveAssetMimeType,
  sniffImageMimeType,
} from './file-policy'

const PARAMETERIZED_SVG_MIMES = [
  'image/svg+xml;charset=utf-8',
  'image/svg+xml; charset=UTF-8',
  'IMAGE/SVG+XML',
  '  image/svg+xml ; boundary=abc',
  'image/svg+xml;charset=binary',
]

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values)
}

function asciiBytes(text: string, padTo = 0): Uint8Array {
  const out = new Uint8Array(Math.max(text.length, padTo))
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
  return out
}

const PNG_BYTES = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00)
const JPEG_BYTES = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10)
const GIF_BYTES = asciiBytes('GIF89a', 16)
const WEBP_BYTES = asciiBytes('RIFF0000WEBPVP8 ', 24)
const AVIF_BYTES = asciiBytes('0000ftypavif0000', 24)

describe('file-policy MIME normalization', () => {
  for (const mimeType of PARAMETERIZED_SVG_MIMES) {
    it(`rejects parameterized SVG MIME: ${JSON.stringify(mimeType)}`, () => {
      // Even with a non-svg filename the normalized type must be blocked.
      expect(isDangerousAssetFile('innocent.png', mimeType)).toBe(true)
      expect(isDangerousAssetFile('icon.svg', mimeType)).toBe(true)
    })
  }

  it('strips parameters when resolving the stored MIME type', () => {
    expect(resolveAssetMimeType('photo.png', 'image/png;charset=binary')).toBe('image/png')
    expect(resolveAssetMimeType('doc.pdf', 'APPLICATION/PDF; charset=utf-8')).toBe(
      'application/pdf'
    )
  })

  it('filters parameterized dangerous types out of tenant allowlists', () => {
    const normalized = normalizeAllowedAssetMimeTypes([
      'image/svg+xml;charset=utf-8',
      'text/html; charset=utf-8',
      'image/*',
    ])
    expect(normalized).toEqual(['image/*'])
  })

  it('matches allowlisted wildcards after parameter stripping', () => {
    expect(isAllowedAssetMimeType('image/png;charset=binary', ['image/*'])).toBe(true)
    expect(isAllowedAssetMimeType('image/svg+xml;charset=utf-8', ['image/*'])).toBe(true)
    // Wildcard match alone is not sufficient — the danger check blocks SVG.
    expect(isDangerousAssetFile('x.png', 'image/svg+xml;charset=utf-8')).toBe(true)
  })

  it('keeps the extension blocklist for misleading MIME declarations', () => {
    expect(isDangerousAssetFile('payload.svg', 'image/png')).toBe(true)
    expect(isDangerousAssetFile('shell.sh', 'text/plain')).toBe(true)
    expect(isDangerousAssetFile('page.html', 'application/pdf')).toBe(true)
  })
})

describe('file-policy magic-byte sniffer', () => {
  it('detects known image signatures', () => {
    expect(sniffImageMimeType(PNG_BYTES)).toBe('image/png')
    expect(sniffImageMimeType(JPEG_BYTES)).toBe('image/jpeg')
    expect(sniffImageMimeType(GIF_BYTES)).toBe('image/gif')
    expect(sniffImageMimeType(asciiBytes('GIF87a', 16))).toBe('image/gif')
    expect(sniffImageMimeType(WEBP_BYTES)).toBe('image/webp')
    expect(sniffImageMimeType(AVIF_BYTES)).toBe('image/avif')
    expect(sniffImageMimeType(asciiBytes('0000ftypavis0000', 24))).toBe('image/avif')
  })

  it('returns null for non-image or truncated bytes', () => {
    expect(sniffImageMimeType(asciiBytes('<svg onload=alert(1)>'))).toBeNull()
    expect(sniffImageMimeType(asciiBytes('%PDF-1.7'))).toBeNull()
    expect(sniffImageMimeType(bytes(0x89, 0x50))).toBeNull()
    expect(sniffImageMimeType(new Uint8Array(0))).toBeNull()
  })

  it('rejects declared-image content whose bytes do not match', () => {
    expect(imageContentMatchesMimeType(JPEG_BYTES, 'image/png')).toBe(false)
    expect(imageContentMatchesMimeType(PNG_BYTES, 'image/jpeg')).toBe(false)
    expect(imageContentMatchesMimeType(asciiBytes('<html>'), 'image/webp')).toBe(false)
    expect(imageContentMatchesMimeType(asciiBytes('RIFF0000WAVE'), 'image/webp')).toBe(false)
  })

  it('accepts matching content and rejects unsniffable image subtypes', () => {
    expect(imageContentMatchesMimeType(PNG_BYTES, 'image/png')).toBe(true)
    expect(imageContentMatchesMimeType(WEBP_BYTES, 'image/webp')).toBe(true)
    expect(imageContentMatchesMimeType(JPEG_BYTES, 'image/jpg')).toBe(true)
    expect(imageContentMatchesMimeType(JPEG_BYTES, 'image/tiff')).toBe(false)
    expect(imageContentMatchesMimeType(PNG_BYTES, 'image/heic')).toBe(false)
    expect(imageContentMatchesMimeType(PNG_BYTES, 'application/pdf')).toBe(true)
  })
})