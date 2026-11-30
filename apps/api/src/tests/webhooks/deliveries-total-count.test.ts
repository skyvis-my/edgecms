/**
 * Regression tests: the delivery ledger must report the real total.
 *
 * `getDeliveries` returned `total: deliveries.length`, i.e. the page length, while
 * `findDeliveries` clamped the page to 100. `GET /:webhookId/deliveries` is how an
 * operator answers "did this webhook fire?" — with 120 real deliveries they read
 * `total: 100`, concluded the webhook had exactly 100 deliveries, and never paged
 * further. The audit trail beyond the first window was invisible.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { webhookDeliveries } from '@/database/schema/webhooks.schema'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import { webhooksService } from '@/webhooks/webhooks.service'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  vi.clearAllMocks()
})

afterEach(() => {
  harness?.close()
})

async function seedWebhook(id: string, tenantId = 'global') {
  const timestamp = new Date().toISOString()
  await webhooksRepository.create(db, {
    id,
    tenantId,
    url: 'https://hooks.example.com/endpoint',
    events: ['entry.published'],
    secret: 'test-signing-secret',
    createdAt: timestamp,
    updatedAt: timestamp,
  })
}

/** `n` delivery rows for one webhook, with distinct event ids per (event, webhook). */
async function seedDeliveries(webhookId: string, n: number, prefix = 'evt') {
  const base = Date.parse('2026-01-01T00:00:00.000Z')
  await db
    .insert(webhookDeliveries)
    .values(
      Array.from({ length: n }, (_, i) => ({
        id: `${webhookId}-d-${prefix}-${i}`,
        webhookId,
        eventId: `${prefix}-${webhookId}-${i}`,
        eventType: 'entry.published',
        payload: { id: `${prefix}-${i}` },
        status: i % 3 === 0 ? 'failed' : 'delivered',
        attempts: 1,
        lastAttemptAt: new Date(base + i * 1000).toISOString(),
        nextRetryAt: null,
        responseStatus: 200,
        responseBody: 'ok',
        createdAt: new Date(base + i * 1000).toISOString(),
      }))
    )
    .run()
}

describe('delivery ledger total', () => {
  it('reports the real count, not the page length, past the 100-row window', async () => {
    await seedWebhook('hook-1')
    await seedDeliveries('hook-1', 120)

    const result = await webhooksService.getDeliveries(db, 'hook-1', 'global')

    expect(result.success).toBe(true)
    if (!result.success) return
    // The page is still bounded...
    expect((result.data.deliveries as unknown[]).length).toBeLessThanOrEqual(100)
    // ...but the total is the whole trail, so paging past window 1 is possible.
    expect(result.data.total).toBe(120)
  })

  it('keeps the total stable across pages', async () => {
    await seedWebhook('hook-1')
    await seedDeliveries('hook-1', 120)

    const page2 = await webhooksService.getDeliveries(db, 'hook-1', 'global', {
      limit: 50,
      offset: 50,
    })

    expect(page2.success).toBe(true)
    if (!page2.success) return
    expect((page2.data.deliveries as unknown[]).length).toBe(50)
    expect(page2.data.total).toBe(120)
  })

  it('counts only the requested webhook', async () => {
    await seedWebhook('hook-1')
    await seedWebhook('hook-2')
    await seedDeliveries('hook-1', 7)
    await seedDeliveries('hook-2', 3)

    const first = await webhooksService.getDeliveries(db, 'hook-1', 'global')

    expect(first.success).toBe(true)
    if (!first.success) return
    expect(first.data.total).toBe(7)
  })

  it('sums to the full trail when pages are walked', async () => {
    await seedWebhook('hook-1')
    await seedDeliveries('hook-1', 120)

    const seen = new Set<string>()
    let reportedTotal = 0
    for (const offset of [0, 50, 100, 150]) {
      const page = await webhooksService.getDeliveries(db, 'hook-1', 'global', {
        limit: 50,
        offset,
      })
      expect(page.success).toBe(true)
      if (!page.success) return
      reportedTotal = page.data.total
      for (const row of page.data.deliveries as Array<{ id: string }>) seen.add(row.id)
    }

    expect(reportedTotal).toBe(120)
    expect(seen.size).toBe(120)
  })

  it('reports zero for a webhook with no deliveries', async () => {
    await seedWebhook('hook-empty')

    const result = await webhooksService.getDeliveries(db, 'hook-empty', 'global')

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.total).toBe(0)
    expect(result.data.deliveries).toEqual([])
  })

  it('still 404s for an unknown webhook instead of counting', async () => {
    const result = await webhooksService.getDeliveries(db, 'missing', 'global')
    expect(result.success).toBe(false)
  })
})
