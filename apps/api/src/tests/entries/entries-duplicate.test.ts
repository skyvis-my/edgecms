import { describe, it, expect, beforeEach } from 'bun:test'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'

const { entriesService } = await import(`@/entries/entries.service?bypass=${Date.now()}`)

describe('entriesService.duplicate', () => {
  let mockDb: Database

  it('creates a new entry with cloned data and draft status', async () => {
    // Setup mock data
    const originalEntry = {
      id: 'entry-1',
      collectionId: 'col-1',
      slug: 'original-slug',
      status: 'published' as const,
      data: { title: 'Original Title', content: 'Original Content' },
      version: 3,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-02T00:00:00Z',
    }

    const duplicatedEntry = {
      id: 'mock-uuid-1',
      collectionId: 'col-1',
      slug: 'original-slug-copy',
      status: 'draft' as const,
      data: { title: 'Original Title', content: 'Original Content' },
      version: 1,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    }

    // Mock the repository methods
    entriesRepository.findById = async () => originalEntry
    entriesRepository.findByCollectionAndSlug = async () => undefined
    entriesRepository.create = async () => duplicatedEntry

    const result = await entriesService.duplicate(mockDb, 'entry-1', 'user-1', 'tenant-1')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.slug).toBe('original-slug-copy')
      expect(result.data.status).toBe('draft')
      expect(result.data.version).toBe(1)
      expect(result.data.data).toEqual(originalEntry.data)
    }
  })

  it('returns NOT_FOUND for non-existent entry', async () => {
    entriesRepository.findById = async () => undefined

    const result = await entriesService.duplicate(mockDb, 'non-existent-id', 'user-1', 'tenant-1')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('NOT_FOUND')
    }
  })

  it('generates unique slug with suffix if copy already exists', async () => {
    const originalEntry = {
      id: 'entry-1',
      collectionId: 'col-1',
      slug: 'original-slug',
      status: 'published' as const,
      data: { title: 'Original Title' },
      version: 1,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    }

    let slugCheckCount = 0
    entriesRepository.findById = async () => originalEntry
    entriesRepository.findByCollectionAndSlug = async (_db, _collectionId, slug) => {
      // First check: original-slug-copy exists
      // Second check: original-slug-copy-1 exists  
      // Third check: original-slug-copy-2 is available
      slugCheckCount++
      if (slug === 'original-slug-copy' && slugCheckCount === 1) {
        return { id: 'existing-copy-1' } as any
      }
      if (slug === 'original-slug-copy-1' && slugCheckCount === 2) {
        return { id: 'existing-copy-2' } as any
      }
      return undefined
    }
    entriesRepository.create = async (db, data) => data as any

    const result = await entriesService.duplicate(mockDb, 'entry-1', 'user-1', 'tenant-1')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.slug).toBe('original-slug-copy-2')
    }
  })
})
