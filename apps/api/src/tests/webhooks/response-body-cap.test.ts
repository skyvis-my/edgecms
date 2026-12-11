/**
 * Regression tests: webhook response bodies must be read with a hard cap.
 *
 * The consumer and the test-delivery path previously called
 * `response.text()` (buffering the ENTIRE body) and only then sliced to
 * 10,240 chars — a hostile endpoint streaming gigabytes would OOM the
 * Worker before truncation. `readResponseBodyCapped` streams and stops at
 * maxChars*4 bytes, cancelling the reader.
 */

import { describe, expect, it } from 'bun:test'
import { readResponseBodyCapped } from '../../webhooks/webhook-delivery.service'

function streamResponse(totalChunks: number, chunkText: string) {
  const encoder = new TextEncoder()
  let pulls = 0
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      if (pulls > totalChunks) {
        controller.close()
        return
      }
      controller.enqueue(encoder.encode(chunkText))
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: new Response(stream),
    stats: () => ({ pulls, cancelled }),
  }
}

describe('readResponseBodyCapped', () => {
  it('returns small bodies unchanged', async () => {
    const response = new Response('hello webhook')

    expect(await readResponseBodyCapped(response, 10240)).toBe('hello webhook')
  })

  it('returns an empty string when there is no body', async () => {
    const response = new Response(null, { status: 204 })

    expect(await readResponseBodyCapped(response, 10240)).toBe('')
  })

  it('truncates an oversized streamed body to maxChars chars', async () => {
    // 100 chunks x 1000 chars = 100k chars available; stored cap is 10240.
    const { response } = streamResponse(100, 'a'.repeat(1000))

    const body = await readResponseBodyCapped(response, 10240)

    expect(body.length).toBe(10240)
    expect(body).toBe('a'.repeat(10240))
  })

  it('stops reading a huge stream early instead of buffering it all', async () => {
    // 10,000 chunks available; the cap must stop after ~41 chunks
    // (10240 chars x 4 bytes / 1000 bytes per chunk), not drain all 10k.
    const { response, stats } = streamResponse(10_000, 'b'.repeat(1000))

    const body = await readResponseBodyCapped(response, 10240)

    expect(body.length).toBe(10240)
    expect(stats().pulls).toBeLessThan(100)
    expect(stats().cancelled).toBe(true)
  })

  it('handles a single oversized chunk without retaining it whole', async () => {
    const response = new Response('x'.repeat(1_000_000))

    const body = await readResponseBodyCapped(response, 10240)

    expect(body).toBe('x'.repeat(10240))
  })

  it('truncates multi-byte content by characters, not bytes', async () => {
    // 'é' is 2 UTF-8 bytes; 20k chars = 40k bytes, within the byte budget,
    // so the char slice is what bounds the result.
    const response = new Response('é'.repeat(20_000))

    const body = await readResponseBodyCapped(response, 10240)

    expect(body.length).toBe(10240)
    expect(body).toBe('é'.repeat(10240))
  })

  it('respects a smaller custom cap', async () => {
    const response = new Response('abcdefghij')

    expect(await readResponseBodyCapped(response, 4)).toBe('abcd')
  })
})
