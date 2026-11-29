import { describe, expect, it } from 'bun:test'
import {
  TRACEPARENT_REGEX,
  buildTraceparent,
  createTraceparentHeader,
  getOrCreateRequestId,
  isValidInboundRequestId,
} from './tracing'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

describe('buildTraceparent (outbound webhook contract)', () => {
  it('derives a valid 32-hex trace id from a dashed UUID requestId', () => {
    const requestId = '4bf92f35-77b3-4da6-a3ce-929d0e0e4736'
    const traceparent = buildTraceparent(requestId)
    expect(traceparent).toMatch(TRACEPARENT_REGEX)
    const [version, traceId, spanId, flags] = traceparent.split('-')
    expect(version).toBe('00')
    expect(flags).toBe('01')
    expect(traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(spanId).toMatch(/^[a-f0-9]{16}$/)
    expect(traceId).not.toBe('0'.repeat(32))
    expect(spanId).not.toBe('0'.repeat(16))
  })

  it('accepts a 32-hex trace id unchanged', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    expect(buildTraceparent(traceId).split('-')[1]).toBe(traceId)
  })

  it('never emits an all-zero trace id', () => {
    const traceparent = buildTraceparent('00000000-0000-0000-0000-000000000000')
    expect(traceparent).toMatch(TRACEPARENT_REGEX)
    expect(traceparent.split('-')[1]).not.toBe('0'.repeat(32))
  })

  it('produces a deterministic trace id for non-hex request ids', () => {
    const a = buildTraceparent('job-webhook-42')
    const b = buildTraceparent('job-webhook-42')
    expect(a).toMatch(TRACEPARENT_REGEX)
    expect(a.split('-')[1]).toBe(b.split('-')[1])
  })

  it('createTraceparentHeader keeps the same contract', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const header = createTraceparentHeader(traceId)
    expect(header).toMatch(TRACEPARENT_REGEX)
    expect(header).toContain(traceId)
    expect(header.endsWith('-01')).toBe(true)
  })
})

describe('inbound x-request-id validation', () => {
  it('accepts dashed UUID and 32-hex shapes', () => {
    const uuid = '4bf92f35-77b3-4da6-a3ce-929d0e0e4736'
    const hex = '4bf92f3577b34da6a3ce929d0e0e4736'
    expect(isValidInboundRequestId(uuid)).toBe(true)
    expect(isValidInboundRequestId(hex)).toBe(true)
    expect(
      getOrCreateRequestId(
        new Request('http://localhost/', { headers: { 'x-request-id': uuid } })
      )
    ).toBe(uuid)
    expect(
      getOrCreateRequestId(
        new Request('http://localhost/', { headers: { 'x-request-id': hex } })
      )
    ).toBe(hex)
  })

  it('mints a fresh UUID for malformed or injection-shaped ids', () => {
    // HTTP field-value-safe shapes only: the Request constructor rejects control
    // characters outright, so those are covered against the validator directly.
    const malformed = [
      'custom-request-id-123',
      'id with spaces',
      'x'.repeat(200),
      '{"json":"payload"}',
      '',
    ]
    for (const bad of malformed) {
      const id = getOrCreateRequestId(
        new Request('http://localhost/', { headers: { 'x-request-id': bad } })
      )
      expect(id).toMatch(UUID_RE)
      expect(id).not.toBe(bad)
    }
    for (const hostile of ['abc\ninjected-log-line', 'abc\r\nX-Forged: 1']) {
      expect(isValidInboundRequestId(hostile)).toBe(false)
    }
  })

  it('still prefers a valid inbound traceparent over x-request-id', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const request = new Request('http://localhost/', {
      headers: {
        traceparent: `00-${traceId}-00f067e047910b95-01`,
        'x-request-id': '4bf92f35-77b3-4da6-a3ce-929d0e0e4736',
      },
    })
    expect(getOrCreateRequestId(request)).toBe(traceId)
  })
})