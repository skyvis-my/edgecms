import { beforeEach, describe, expect, it } from 'bun:test'
import type { CommandEnvelope, PreviewReceiptRecord } from '@edgecms/schemas/commands'
import {
  createPreviewReceipt,
  getPreviewReceipt,
  markPreviewReceiptConsumed,
  verifyPreviewReceipt,
  __resetPreviewReceiptStoreForTests,
} from '@/ai/preview-receipt.service'

/** Minimal KV double backed by a Map shared across "isolates" in a test. */
function createMemoryKv() {
  const store = new Map<string, string>()
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
  } as unknown as KVNamespace
  return { kv, store }
}

function envelope(): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'KV authority' } },
    actor: { userId: 'user1', source: 'ai' },
    timestamp: new Date().toISOString(),
  }
}

// Global-mount receipts are keyed under the 'global' partition prefix
// (mint / verify-read / consumed-write parity — see
// tests/mcp/mcp-receipt-kv-key-parity.test.ts).
const KV_KEY = 'global:preview_receipt:'

describe('preview receipt KV authority (cross-isolate replay protection)', () => {
  beforeEach(() => {
    __resetPreviewReceiptStoreForTests()
  })

  it('rejects a receipt consumed in KV even when the memory copy says unused', async () => {
    const { kv, store } = createMemoryKv()
    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1', kv })

    // Simulate consumption by ANOTHER isolate: only the KV record is marked.
    const raw = store.get(`${KV_KEY}${receipt.receiptId}`)!
    const record = JSON.parse(raw) as PreviewReceiptRecord
    record.consumedAt = new Date().toISOString()
    store.set(`${KV_KEY}${receipt.receiptId}`, JSON.stringify(record))

    // The local memory copy still says unused — KV must win.
    const verification = await verifyPreviewReceipt({
      receiptId: receipt.receiptId,
      userId: 'user1',
      kv,
    })
    expect(verification.valid).toBe(false)
    expect(verification.error).toBe('RECEIPT_ALREADY_USED')
  })

  it('consume persists the consumed flag to KV before returning true', async () => {
    const { kv, store } = createMemoryKv()
    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1', kv })

    const consumed = await markPreviewReceiptConsumed(receipt.receiptId, kv)
    expect(consumed).toBe(true)

    const raw = store.get(`${KV_KEY}${receipt.receiptId}`)!
    const record = JSON.parse(raw) as PreviewReceiptRecord
    expect(record.consumedAt).toBeDefined()
  })

  it('a fresh isolate (empty memory) observes KV consumption and rejects replay', async () => {
    const { kv } = createMemoryKv()
    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1', kv })

    // Another isolate consumes the receipt; this isolate's memory is wiped.
    await markPreviewReceiptConsumed(receipt.receiptId, kv)
    __resetPreviewReceiptStoreForTests()

    const verification = await verifyPreviewReceipt({
      receiptId: receipt.receiptId,
      userId: 'user1',
      kv,
    })
    expect(verification.valid).toBe(false)
    expect(verification.error).toBe('RECEIPT_ALREADY_USED')
  })

  it('consumption of a memory-only receipt is promoted into KV for other isolates', async () => {
    const { kv, store } = createMemoryKv()
    // Minted without KV (e.g. KV put failed at creation): memory-only record.
    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1' })
    expect(store.size).toBe(0)

    const consumed = await markPreviewReceiptConsumed(receipt.receiptId, kv)
    expect(consumed).toBe(true)
    const raw = store.get(`${KV_KEY}${receipt.receiptId}`)
    expect(raw).toBeDefined()
    expect((JSON.parse(raw!) as PreviewReceiptRecord).consumedAt).toBeDefined()
  })

  it('reports false and degrades to memory when KV persistence fails', async () => {
    const brokenKv = {
      get: async () => {
        throw new Error('KV down')
      },
      put: async () => {
        throw new Error('KV down')
      },
    } as unknown as KVNamespace

    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1' })
    const consumed = await markPreviewReceiptConsumed(receipt.receiptId, brokenKv)
    expect(consumed).toBe(false)

    // Same-isolate replay is still blocked via the memory cache.
    const verification = await verifyPreviewReceipt({ receiptId: receipt.receiptId, userId: 'user1' })
    expect(verification.valid).toBe(false)
    expect(verification.error).toBe('RECEIPT_ALREADY_USED')
  })

  it('keeps tenant-scoped KV keys isolated', async () => {
    const { kv, store } = createMemoryKv()
    const receipt = await createPreviewReceipt({
      commands: [envelope()],
      userId: 'user1',
      tenantId: 'tenant-a',
      kv,
    })
    await markPreviewReceiptConsumed(receipt.receiptId, kv, 'tenant-a')
    expect(store.has(`tenant-a:preview_receipt:${receipt.receiptId}`)).toBe(true)

    const verification = await verifyPreviewReceipt({
      receiptId: receipt.receiptId,
      userId: 'user1',
      tenantId: 'tenant-a',
      kv,
    })
    expect(verification.valid).toBe(false)
    expect(verification.error).toBe('RECEIPT_ALREADY_USED')

    // Another tenant must not see (or replay) the receipt.
    const crossTenant = await verifyPreviewReceipt({
      receiptId: receipt.receiptId,
      userId: 'user1',
      tenantId: 'tenant-b',
      kv,
    })
    expect(crossTenant.valid).toBe(false)
  })

  it('getPreviewReceipt prefers the authoritative KV record over a stale memory cache', async () => {
    const { kv, store } = createMemoryKv()
    const receipt = await createPreviewReceipt({ commands: [envelope()], userId: 'user1', kv })

    const raw = store.get(`${KV_KEY}${receipt.receiptId}`)!
    const record = JSON.parse(raw) as PreviewReceiptRecord
    record.consumedAt = new Date().toISOString()
    store.set(`${KV_KEY}${receipt.receiptId}`, JSON.stringify(record))

    const fetched = await getPreviewReceipt(receipt.receiptId, kv)
    expect(fetched?.consumedAt).toBeDefined()
  })

  it('still verifies an unused receipt end-to-end with KV present', async () => {
    const { kv } = createMemoryKv()
    const cmds = [envelope()]
    const receipt = await createPreviewReceipt({ commands: cmds, userId: 'user1', kv })
    const verification = await verifyPreviewReceipt({
      receiptId: receipt.receiptId,
      userId: 'user1',
      kv,
      commandsToVerify: cmds,
    })
    expect(verification.valid).toBe(true)
  })
})