/**
 * REST publishing effects must persist durable webhook intent.
 *
 * The command engine writes a webhook_outbox row with its commit, so a
 * crash after commit still delivers via the relay. REST mutations only
 * awaited a live eventBus.emit (queueMicrotask dispatch, no waitUntil):
 * an eviction or producer failure after the REST commit lost the webhook
 * permanently while the API reported success. runPublishingEffects must
 * enqueue an outbox row per emitted event BEFORE the live emit, carrying
 * the same payload shape and outboxEventId link the relay expects.
 *
 * Runs against the real-D1 harness; assertions read the webhook_outbox
 * table directly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb } from '../../database/db'
import { runPublishingEffects } from '../../entries/publishing-effects'
import type { EntryRow } from '../../entries/entries.repository'

function entryRow(overrides: Partial<EntryRow>): EntryRow {
  return {
    id: 'entry-1',
    collectionId: 'col-1',
    slug: 'hello',
    status: 'draft',
    data: { title: 'Hello' },
    tenantId: 'acme',
    ...overrides,
  } as EntryRow
}

describe('runPublishingEffects webhook outbox durability', () => {
  let harness: RealD1Harness

  beforeAll(async () => {
    harness = await createRealD1()
  })

  afterAll(() => {
    harness.close()
  })

  it('enqueues a pending outbox row for a REST update event', async () => {
    await runPublishingEffects({
      db: createDb(harness.db),
      effects: { userId: 'user-1' },
      action: 'update',
      entryId: 'entry-1',
      collectionId: 'col-1',
      collectionSlug: 'articles',
      before: entryRow({ status: 'draft' }),
      after: entryRow({ status: 'draft', data: { title: 'Hello v2' } }),
      tenantId: 'acme',
    })

    const result = await harness.execute(
      "SELECT event_id, event_type, status, tenant_scope, payload FROM webhook_outbox WHERE event_type = 'entry.updated'"
    )
    expect(result.rows).toHaveLength(1)
    const row = result.rows[0]!
    expect(String(row[2])).toBe('pending')
    expect(String(row[3])).toBe('acme')
    const payload = JSON.parse(String(row[4])) as {
      event?: string
      metadata?: { outboxEventId?: string }
      after?: { data?: { title?: string } }
    }
    expect(payload.event).toBe('entry.updated')
    expect(payload.metadata?.outboxEventId).toBe(String(row[0]))
    expect(payload.after?.data?.title).toBe('Hello v2')
  })
})
