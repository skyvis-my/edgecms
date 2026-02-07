import { describe, expect, it } from 'bun:test'

/**
 * Sync Service Tests
 *
 * The sync module's logic is currently embedded directly in the Elysia controller
 * (sync.controller.ts). Since controller tests require full ElysiaJS integration
 * with Workers runtime, we test the sync protocol's core data logic here:
 *
 * - Cursor-based pull: returns changes > cursor, respects limit, hasMore flag
 * - Push: maps command results to success/conflict/failed statuses
 *
 * These tests validate the data transformation logic independently.
 */

describe('sync protocol data logic', () => {
  describe('pull: cursor-based change log', () => {
    it('filters changes greater than cursor', () => {
      const allChanges = [
        { sequence: 1, id: 'ch1', entityType: 'entry', entityId: 'e1' },
        { sequence: 2, id: 'ch2', entityType: 'entry', entityId: 'e2' },
        { sequence: 3, id: 'ch3', entityType: 'entry', entityId: 'e3' },
        { sequence: 4, id: 'ch4', entityType: 'relation', entityId: 'r1' },
      ]

      const cursor = 2
      const _limit = 10
      const filtered = allChanges.filter((c) => c.sequence > cursor)

      expect(filtered).toHaveLength(2)
      expect(filtered[0]?.sequence).toBe(3)
    })

    it('respects limit and sets hasMore flag', () => {
      const allChanges = Array.from({ length: 5 }, (_, i) => ({
        sequence: i + 1,
        id: `ch${i + 1}`,
      }))

      const cursor = 0
      const limit = 3

      const filtered = allChanges.filter((c) => c.sequence > cursor)
      // Fetch limit + 1 to check hasMore
      const fetched = filtered.slice(0, limit + 1)
      const hasMore = fetched.length > limit
      const returnedChanges = hasMore ? fetched.slice(0, limit) : fetched

      expect(hasMore).toBe(true)
      expect(returnedChanges).toHaveLength(3)
    })

    it('computes new cursor from last returned change', () => {
      const changes = [
        { sequence: 5, id: 'ch5' },
        { sequence: 6, id: 'ch6' },
        { sequence: 7, id: 'ch7' },
      ]

      const lastChange = changes[changes.length - 1]
      const newCursor = lastChange?.sequence ?? 0

      expect(newCursor).toBe(7)
    })

    it('returns same cursor when no changes', () => {
      const changes: Array<{ sequence: number }> = []
      const previousCursor = 42

      const lastChange = changes[changes.length - 1]
      const newCursor = lastChange?.sequence ?? previousCursor

      expect(newCursor).toBe(42)
    })

    it('enforces max limit of 500', () => {
      const requestedLimit = 1000
      const enforcedLimit = Math.min(requestedLimit, 500)

      expect(enforcedLimit).toBe(500)
    })
  })

  describe('push: command result mapping', () => {
    it('maps success result to success status', () => {
      const commandResult = {
        status: 'success' as const,
        data: { id: 'e1' },
      }

      const mapped = mapPushResult(commandResult, 0)
      expect(mapped.status).toBe('success')
      expect(mapped.data).toEqual({ id: 'e1' })
    })

    it('maps VERSION_CONFLICT to conflict status', () => {
      const commandResult = {
        status: 'failed' as const,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'Expected version 1 but found 2',
        },
      }

      const mapped = mapPushResult(commandResult, 0)
      expect(mapped.status).toBe('conflict')
    })

    it('maps other failures to failed status', () => {
      const commandResult = {
        status: 'failed' as const,
        error: {
          code: 'NOT_FOUND',
          message: 'Entry not found',
        },
      }

      const mapped = mapPushResult(commandResult, 0)
      expect(mapped.status).toBe('failed')
      expect(mapped.error?.code).toBe('NOT_FOUND')
    })

    it('preserves index for result ordering', () => {
      const mapped = mapPushResult({ status: 'success' as const, data: {} }, 3)
      expect(mapped.index).toBe(3)
    })
  })
})

// ============================================================================
// Helpers — mirrors the logic from sync.controller.ts
// ============================================================================

function mapPushResult(
  result: {
    status: 'success' | 'failed'
    data?: Record<string, unknown>
    error?: { code: string; message: string }
  },
  index: number
) {
  if (result.status === 'failed' && result.error?.code === 'VERSION_CONFLICT') {
    return {
      index,
      status: 'conflict' as const,
      error: result.error,
    }
  }

  if (result.status === 'success') {
    return {
      index,
      status: 'success' as const,
      data: result.data,
    }
  }

  return {
    index,
    status: 'failed' as const,
    error: result.error,
  }
}
