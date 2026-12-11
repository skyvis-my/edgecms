import { describe, expect, it, vi } from 'bun:test'

const {
  signPayload,
  signSerializedPayload,
  calculateBackoffDelay,
} = await import(`../../webhooks/webhook-delivery.service?bypass=${Date.now()}`)

describe('webhook delivery service', () => {
  describe('calculateBackoffDelay', () => {
    it('returns 10 seconds for first attempt', () => {
      expect(calculateBackoffDelay(1)).toBe(10)
    })

    it('returns 30 seconds for second attempt', () => {
      expect(calculateBackoffDelay(2)).toBe(30)
    })

    it('returns 90 seconds for third attempt', () => {
      expect(calculateBackoffDelay(3)).toBe(90)
    })

    it('follows exponential backoff with base 3', () => {
      // Formula: 10 * 3^(attempt - 1)
      expect(calculateBackoffDelay(4)).toBe(270)
      expect(calculateBackoffDelay(5)).toBe(810)
    })

    it('caps the exponential component at 900 seconds', () => {
      // 10 * 3^5 = 2430 uncapped; the ceiling keeps late attempts bounded.
      expect(calculateBackoffDelay(6)).toBe(900)
      expect(calculateBackoffDelay(10)).toBe(900)
    })

    it('treats attempt 0 as the first attempt', () => {
      expect(calculateBackoffDelay(0)).toBe(10)
    })

    it('honors a Retry-After floor above the exponential base', () => {
      expect(calculateBackoffDelay(1, 120)).toBe(120)
      expect(calculateBackoffDelay(3, 30)).toBe(90)
    })

    it('caps a Retry-After floor at 3600 seconds', () => {
      expect(calculateBackoffDelay(1, 99999)).toBe(3600)
    })

    it('grows exponentially (each value is 3x the previous) below the cap', () => {
      for (let i = 1; i <= 4; i++) {
        const current = calculateBackoffDelay(i)
        const next = calculateBackoffDelay(i + 1)
        expect(next / current).toBe(3)
      }
    })
  })

  describe('signPayload', () => {
    it('generates HMAC-SHA256 signature headers', async () => {
      const payload = { event: 'entry.created', data: { id: '123' } }
      const secret = 'test-secret'

      const headers = await signPayload(secret, payload)

      expect(headers).toHaveProperty('x-edgecms-signature')
      expect(headers).toHaveProperty('x-webhook-signature')
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
      expect(headers['x-webhook-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('produces matching signatures in both headers', async () => {
      const payload = { event: 'entry.updated' }
      const secret = 'shared-secret'

      const headers = await signPayload(secret, payload)

      expect(headers['x-edgecms-signature']).toBe(headers['x-webhook-signature'])
    })

    it('signSerializedPayload matches signPayload for the same payload', async () => {
      const payload = { event: 'entry.published', data: { id: '42' } }
      const secret = 'serialized-secret'

      const viaObject = await signPayload(secret, payload)
      const viaString = await signSerializedPayload(secret, JSON.stringify(payload))

      expect(viaString).toEqual(viaObject)
    })

    it('produces different signatures for different payloads', async () => {
      const secret = 'test-secret'

      const headers1 = await signPayload(secret, { a: 1 })
      const headers2 = await signPayload(secret, { a: 2 })

      expect(headers1['x-edgecms-signature']).not.toBe(headers2['x-edgecms-signature'])
    })

    it('produces different signatures for different secrets', async () => {
      const payload = { event: 'test' }

      const headers1 = await signPayload('secret-1', payload)
      const headers2 = await signPayload('secret-2', payload)

      expect(headers1['x-edgecms-signature']).not.toBe(headers2['x-edgecms-signature'])
    })

    it('produces deterministic signatures', async () => {
      const payload = { key: 'value' }
      const secret = 'deterministic-secret'

      const headers1 = await signPayload(secret, payload)
      const headers2 = await signPayload(secret, payload)

      expect(headers1['x-edgecms-signature']).toBe(headers2['x-edgecms-signature'])
    })

    it('handles empty object payloads', async () => {
      const headers = await signPayload('secret', {})

      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles nested payloads', async () => {
      const payload = {
        event: 'entry.created',
        data: {
          entry: { id: '123', fields: { title: 'Hello', nested: { deep: true } } },
        },
      }

      const headers = await signPayload('secret', payload)
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles null payload', async () => {
      const headers = await signPayload('secret', null)
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles string payload', async () => {
      const headers = await signPayload('secret', 'plain string')
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles numeric payload', async () => {
      const headers = await signPayload('secret', 42)
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles array payload', async () => {
      const headers = await signPayload('secret', [1, 2, 3])
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('produces different signatures for different key orderings in payload', async () => {
      // JSON.stringify preserves insertion order, so different key orderings may differ
      const headers1 = await signPayload('secret', { a: 1, b: 2 })
      const headers2 = await signPayload('secret', { b: 2, a: 1 })

      // If the JSON serialization differs, signatures differ
      const json1 = JSON.stringify({ a: 1, b: 2 })
      const json2 = JSON.stringify({ b: 2, a: 1 })
      if (json1 !== json2) {
        expect(headers1['x-edgecms-signature']).not.toBe(headers2['x-edgecms-signature'])
      } else {
        expect(headers1['x-edgecms-signature']).toBe(headers2['x-edgecms-signature'])
      }
    })

    it('handles payload with special characters', async () => {
      const payload = { message: 'Hello <script>alert("xss")</script>' }
      const headers = await signPayload('secret', payload)
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('handles payload with unicode content', async () => {
      const payload = { title: '\u3053\u3093\u306b\u3061\u306f\u4e16\u754c', emoji: '\ud83c\udf1f' }
      const headers = await signPayload('secret', payload)
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('rejects empty string secret with a crypto error', async () => {
      await expect(signPayload('', { data: 'test' })).rejects.toThrow()
    })

    it('handles very long secret', async () => {
      const longSecret = 'a'.repeat(1024)
      const headers = await signPayload(longSecret, { data: 'test' })
      expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    })

    it('returns exactly two headers', async () => {
      const headers = await signPayload('secret', { event: 'test' })
      const keys = Object.keys(headers)
      expect(keys).toHaveLength(2)
      expect(keys).toContain('x-edgecms-signature')
      expect(keys).toContain('x-webhook-signature')
    })

    it('signature prefix is always sha256=', async () => {
      const headers = await signPayload('any-secret', { any: 'payload' })
      expect(headers['x-edgecms-signature'].startsWith('sha256=')).toBe(true)
      expect(headers['x-webhook-signature'].startsWith('sha256=')).toBe(true)
    })

    it('hex portion of signature is exactly 64 characters', async () => {
      const headers = await signPayload('secret', { event: 'test' })
      const hexPart = headers['x-edgecms-signature'].slice('sha256='.length)
      expect(hexPart).toHaveLength(64)
      // Ensure it is valid hex
      expect(hexPart).toMatch(/^[a-f0-9]+$/)
    })
  })
})
