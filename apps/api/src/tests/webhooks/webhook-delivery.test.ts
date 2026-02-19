import { describe, expect, it, vi } from 'bun:test'

const { deliverWithRetry } = await import(
  `../../webhooks/webhook-delivery.service?bypass=${Date.now()}`
)

describe('webhook delivery service', () => {
  it('retries webhook delivery with backoff', async () => {
    const deliver = vi
      .fn<() => Promise<{ success: boolean; status: number; body: string }>>()
      .mockResolvedValueOnce({ success: false, status: 500, body: 'temporary error' })
      .mockResolvedValueOnce({ success: true, status: 200, body: 'ok' })

    const result = await deliverWithRetry(deliver, {
      maxRetries: 3,
      backoffDelaySeconds: () => 0,
      wait: async () => undefined,
    })

    expect(result.attempts).toBeGreaterThan(1)
    expect(result.success).toBe(true)
  })
})
