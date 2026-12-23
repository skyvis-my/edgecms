import '../../../test-utils/setup'
import { describe, expect, it } from 'bun:test'
import {
  assetMatchesFieldConstraints,
  formatMediaConstraintsHint,
  parseAcceptTokens,
} from './asset-picker'

describe('media field constraint helpers (R42 PE-184)', () => {
  it('parses accept tokens like the server validator', () => {
    expect(parseAcceptTokens('image/png, .PDF, IMAGE/*')).toEqual(['image/png', '.pdf', 'image/*'])
    expect(parseAcceptTokens(undefined)).toEqual([])
    expect(parseAcceptTokens('')).toEqual([])
  })

  it('matches exact MIME, prefix, and extension tokens', () => {
    const png = { mimeType: 'image/png', filename: 'photo.PNG', size: 10 }
    expect(assetMatchesFieldConstraints(png, ['image/png'], null)).toBe(true)
    expect(assetMatchesFieldConstraints(png, ['image/jpeg'], null)).toBe(false)
    expect(assetMatchesFieldConstraints(png, ['image/*'], null)).toBe(true)
    expect(assetMatchesFieldConstraints(png, ['.png'], null)).toBe(true)
    expect(assetMatchesFieldConstraints(png, ['.jpg'], null)).toBe(false)
  })

  it('enforces the size cap inclusively', () => {
    const asset = { mimeType: 'image/png', filename: 'a.png', size: 1000 }
    expect(assetMatchesFieldConstraints(asset, [], 1000)).toBe(true)
    expect(assetMatchesFieldConstraints(asset, [], 999)).toBe(false)
    expect(assetMatchesFieldConstraints(asset, [], null)).toBe(true)
  })

  it('formats the constraints hint', () => {
    expect(formatMediaConstraintsHint('image/png, image/jpeg', 1024 * 1024)).toBe(
      'Accepted types: image/png, image/jpeg · Max size: 1 MB'
    )
    expect(formatMediaConstraintsHint(undefined, 512)).toBe('Max size: 512 B')
    expect(formatMediaConstraintsHint('image/png', undefined)).toBe('Accepted types: image/png')
    expect(formatMediaConstraintsHint(undefined, undefined)).toBeNull()
  })
})
