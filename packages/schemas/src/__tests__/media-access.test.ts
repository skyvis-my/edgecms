import { describe, expect, it } from 'bun:test'
import {
  canExposeContentApiTokenToBrowser,
  canMutateSurface,
  hasPublicAssetCacheProof,
  isAllowedMediaUpload,
  mediaAltTextMetadata,
  mediaFocalPointMetadata,
  mediaUploadPolicy,
  publicAssetCachePolicy,
  requiresSignedPrivateAssetAccess,
  roleCapabilityMatrix,
  signedAssetAccessPolicy,
  versionRetentionPolicy,
} from '../media-access'

describe('@edgecms/schemas media access', () => {
  it('validates version retention policy docs inputs', () => {
    const result = versionRetentionPolicy({
      tenantSlug: 'acme',
      retainVersions: 20,
      archiveAfterDays: 180,
    })

    expect(result).toMatchObject({ tenantSlug: 'acme', retainVersions: 20 })
  })

  it('keeps content API tokens out of browser contracts', () => {
    expect(canExposeContentApiTokenToBrowser('unsupported')).toBe(false)
    expect(canExposeContentApiTokenToBrowser('server-only')).toBe(false)
  })

  it('validates role capability matrix rows', () => {
    const result = roleCapabilityMatrix({
      role: 'editor',
      surface: 'admin:entries',
      canRead: true,
      canMutate: true,
      canManage: false,
    })

    expect(result).toMatchObject({ role: 'editor', surface: 'admin:entries' })
  })

  it('requires tenant context before mutating admin surfaces', () => {
    const capability = roleCapabilityMatrix({
      role: 'editor',
      surface: 'admin:assets',
      canRead: true,
      canMutate: true,
      canManage: false,
    })

    expect(canMutateSurface(capability, 'acme')).toBe(true)
    expect(canMutateSurface(capability, undefined)).toBe(false)
  })

  it('never treats public surfaces as mutable', () => {
    const capability = roleCapabilityMatrix({
      role: 'admin',
      surface: 'public:content',
      canRead: true,
      canMutate: true,
      canManage: true,
    })

    expect(canMutateSurface(capability, 'acme')).toBe(false)
  })

  it('validates media alt text metadata', () => {
    const result = mediaAltTextMetadata({
      tenantSlug: 'acme',
      assetId: 'asset-1',
      altText: 'Hero image showing product dashboard',
      caption: 'Spring campaign',
      credit: 'Photo by design team',
    })

    expect(result).toMatchObject({ assetId: 'asset-1', credit: 'Photo by design team' })
  })

  it('validates media focal point metadata', () => {
    const result = mediaFocalPointMetadata({
      tenantSlug: 'acme',
      assetId: 'asset-1',
      x: 0.4,
      y: 0.6,
    })

    expect(result).toMatchObject({ x: 0.4, y: 0.6 })
    expect(mediaFocalPointMetadata({ tenantSlug: 'acme', assetId: 'asset-1', x: 2, y: 0.5 }))
      .toHaveProperty('issues')
  })

  it('validates tenant media upload policy', () => {
    const result = mediaUploadPolicy({
      tenantSlug: 'acme',
      maxUploadBytes: 5 * 1024 * 1024,
      allowedMimeTypes: ['image/*', 'application/pdf'],
    })

    expect(result).toMatchObject({ tenantSlug: 'acme' })
    expect(isAllowedMediaUpload(result, { size: 1024, mimeType: 'image/png' })).toBe(true)
    expect(isAllowedMediaUpload(result, { size: 6 * 1024 * 1024, mimeType: 'image/png' })).toBe(false)
    expect(isAllowedMediaUpload(result, { size: 1024, mimeType: 'text/html' })).toBe(false)
  })

  it('validates public asset cache policy proof', () => {
    const result = publicAssetCachePolicy({
      cacheControl: 'public, max-age=31536000, immutable',
      cdnCacheControl: 'public, max-age=31536000',
      immutable: true,
    })

    expect(hasPublicAssetCacheProof(result)).toBe(true)
  })

  it('validates signed private asset access boundary without exposing a public route', () => {
    const policy = signedAssetAccessPolicy({
      tenantSlug: 'acme',
      assetId: 'asset-1',
      private: true,
      expiresAt: '2026-06-08T12:00:00.000Z',
      signatureRef: 'ASSET_SIGNING_SECRET',
    })

    expect(requiresSignedPrivateAssetAccess(policy)).toBe(true)
  })
})
