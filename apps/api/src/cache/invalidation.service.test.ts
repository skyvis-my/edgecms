import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { asMockedObj } from '../../test-utils/typed-mock'

const { extractCacheTagsFromCommand, invalidateByTags } = await import(
  `./invalidation.service?bypass=${Date.now()}`
)

vi.mock('./kv.service', () => ({
  kvService: {
    incrementVersion: vi.fn().mockResolvedValue(2),
    getCurrentVersion: vi.fn().mockResolvedValue(1),
  },
}))

vi.mock('./snapshot.service', () => ({
  snapshotService: {
    getSnapshotKeysByTag: vi.fn().mockResolvedValue([]),
  },
}))

import { kvService } from './kv.service'
import { snapshotService } from './snapshot.service'

const mockKvService = asMockedObj(kvService)
const mockSnapshotService = asMockedObj(snapshotService)

describe('invalidation.service', () => {
  const db = {} as Database
  let kv: KVNamespace

  beforeEach(() => {
    vi.clearAllMocks()
    kv = {
      get: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    } as unknown as KVNamespace
  })

  describe('invalidateByTags', () => {
    it('returns empty when no tags provided', async () => {
      const result = await invalidateByTags(db, kv, [])
      expect(result.invalidatedKeys).toEqual([])
    })

    it('looks up snapshot keys by tag and increments version', async () => {
      mockSnapshotService.getSnapshotKeysByTag.mockResolvedValue(['snapshot:articles:en:list'])
      mockKvService.incrementVersion.mockResolvedValue(2)

      const result = await invalidateByTags(db, kv, ['collection:c1'])

      expect(mockSnapshotService.getSnapshotKeysByTag).toHaveBeenCalledWith(db, 'collection:c1')
      expect(mockKvService.incrementVersion).toHaveBeenCalledWith(kv, 'articles', 'en', undefined)
      expect(result.invalidatedKeys).toContain('snapshot:articles:en:list')
    })

    it('handles multiple tags with overlapping keys', async () => {
      mockSnapshotService.getSnapshotKeysByTag
        .mockResolvedValueOnce(['snapshot:articles:en:list', 'snapshot:articles:en:entry:hello'])
        .mockResolvedValueOnce(['snapshot:articles:en:entry:hello'])
      mockKvService.incrementVersion.mockResolvedValue(2)

      const result = await invalidateByTags(db, kv, ['collection:c1', 'entry:e1'])

      // Should deduplicate collection+locale pairs
      expect(mockKvService.incrementVersion).toHaveBeenCalledTimes(1)
      expect(result.invalidatedKeys).toHaveLength(2)
    })

    it('continues on version increment failure', async () => {
      mockSnapshotService.getSnapshotKeysByTag.mockResolvedValue(['snapshot:articles:en:list'])
      mockKvService.incrementVersion.mockRejectedValue(new Error('KV write failed'))

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await invalidateByTags(db, kv, ['collection:c1'])

      expect(result.invalidatedKeys).toEqual([])
      consoleSpy.mockRestore()
    })

    it('skips keys that cannot be parsed', async () => {
      mockSnapshotService.getSnapshotKeysByTag.mockResolvedValue(['invalid-key-format'])

      const result = await invalidateByTags(db, kv, ['collection:c1'])

      // No parseable key, so no version increment
      expect(mockKvService.incrementVersion).not.toHaveBeenCalled()
      expect(result.invalidatedKeys).toEqual([])
    })
  })

  describe('extractCacheTagsFromCommand', () => {
    it('extracts tags for createEntry', () => {
      const tags = extractCacheTagsFromCommand('createEntry', {
        collectionId: 'c1',
        entryId: 'e1',
      })
      expect(tags).toContain('collection:c1')
      expect(tags).toContain('entry:e1')
    })

    it('extracts tags for updateEntry', () => {
      const tags = extractCacheTagsFromCommand('updateEntry', {
        collectionId: 'c1',
        entryId: 'e1',
      })
      expect(tags).toContain('collection:c1')
      expect(tags).toContain('entry:e1')
    })

    it('extracts tags for deleteEntry', () => {
      const tags = extractCacheTagsFromCommand('deleteEntry', {
        collectionId: 'c1',
        entryId: 'e1',
      })
      expect(tags).toContain('collection:c1')
      expect(tags).toContain('entry:e1')
    })

    it('extracts tags for publishNow', () => {
      const tags = extractCacheTagsFromCommand('publishNow', { entryId: 'e1' })
      expect(tags).toContain('entry:e1')
    })

    it('extracts tags for unpublishNow', () => {
      const tags = extractCacheTagsFromCommand('unpublishNow', { entryId: 'e1' })
      expect(tags).toContain('entry:e1')
    })

    it('extracts tags for linkRelation', () => {
      const tags = extractCacheTagsFromCommand('linkRelation', {
        sourceEntryId: 'e1',
        targetEntryId: 'e2',
      })
      expect(tags).toContain('entry:e1')
      expect(tags).toContain('entry:e2')
    })

    it('extracts tags for unlinkRelation', () => {
      const tags = extractCacheTagsFromCommand('unlinkRelation', {
        sourceEntryId: 'e1',
        targetEntryId: 'e2',
      })
      expect(tags).toContain('entry:e1')
      expect(tags).toContain('entry:e2')
    })

    it('extracts tags for updateSingleton', () => {
      const tags = extractCacheTagsFromCommand('updateSingleton', {
        collectionId: 'c1',
      })
      expect(tags).toContain('collection:c1')
    })

    it('returns empty tags for transaction', () => {
      const tags = extractCacheTagsFromCommand('transaction', {})
      expect(tags).toEqual([])
    })

    it('returns empty tags for unknown command', () => {
      const tags = extractCacheTagsFromCommand('unknownType', {})
      expect(tags).toEqual([])
    })

    it('handles missing payload fields gracefully', () => {
      const tags = extractCacheTagsFromCommand('createEntry', {})
      expect(tags).toEqual([])
    })
  })
})
