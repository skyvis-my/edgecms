import { describe, expect, it } from 'bun:test'
import {
  TRACEPARENT_REGEX,
  buildTraceparent,
  createTraceparentHeader,
  getOrCreateRequestId,
  isValidInboundRequestId,
  isValidInboundTraceparent,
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

  it('mints distinct span ids per call with stable trace ids (ticket 44)', () => {
    const requestId = '123e4567-e89b-12d3-a456-426614174000'
    const a = buildTraceparent(requestId)
    const b = buildTraceparent(requestId)
    expect(a.split('-')[1]).toBe(b.split('-')[1])
    expect(a.split('-')[2]).not.toBe(b.split('-')[2])
    expect(a).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
    expect(b).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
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

describe('W3C all-zero traceparent rejection (null traceparent must not collapse traces)', () => {
  const NULL_TRACEPARENT = '00-00000000000000000000000000000000-0000000000000000-00'
  const ALL_ZERO_SPAN_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'

  it('two genuinely separate requests sending the null traceparent get DIFFERENT ids', () => {
    const first = new Request('http://localhost/a', {
      headers: { traceparent: NULL_TRACEPARENT },
    })
    const second = new Request('http://localhost/b', {
      headers: { traceparent: NULL_TRACEPARENT },
    })
    const id1 = getOrCreateRequestId(first)
    const id2 = getOrCreateRequestId(second)
    expect(id1).not.toBe(id2)
    for (const id of [id1, id2]) {
      expect(id).toMatch(UUID_RE)
      expect(id).not.toBe('0'.repeat(32))
      expect(id).not.toBe('00000000-0000-0000-0000-000000000000')
      // The minted id also yields distinct outbound traceparents downstream.
      expect(buildTraceparent(id).split('-')[1]).not.toBe('0'.repeat(32))
    }
    // And the collapse must not reproduce across repeated calls per request.
    expect(getOrCreateRequestId(first)).toBe(id1)
    expect(getOrCreateRequestId(second)).toBe(id2)
  })

  it('a conforming upstream traceparent still propagates unchanged', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const request = new Request('http://localhost/', {
      headers: { traceparent: `00-${traceId}-00f067e047910b95-01` },
    })
    expect(getOrCreateRequestId(request)).toBe(traceId)
    expect(isValidInboundTraceparent(`00-${traceId}-00f067e047910b95-01`)).toBe(true)
  })

  it('rejects null traceparent and all-zero span-id traceparents', () => {
    expect(isValidInboundTraceparent(NULL_TRACEPARENT)).toBe(false)
    expect(isValidInboundTraceparent(ALL_ZERO_SPAN_TRACEPARENT)).toBe(false)
    expect(isValidInboundTraceparent('invalid')).toBe(false)
    // All-zero span id with a real trace id must NOT echo the trace id either:
    // W3C treats the whole traceparent as invalid.
    const request = new Request('http://localhost/', {
      headers: { traceparent: ALL_ZERO_SPAN_TRACEPARENT },
    })
    const id = getOrCreateRequestId(request)
    expect(id).toMatch(UUID_RE)
    expect(id).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736')
  })

  it('mints fresh ids even when a null traceparent arrives with an all-zero x-request-id', () => {
    const first = new Request('http://localhost/', {
      headers: {
        traceparent: NULL_TRACEPARENT,
        'x-request-id': '00000000000000000000000000000000',
      },
    })
    const second = new Request('http://localhost/', {
      headers: { 'x-request-id': '00000000-0000-0000-0000-000000000000' },
    })
    const id1 = getOrCreateRequestId(first)
    const id2 = getOrCreateRequestId(second)
    expect(id1).toMatch(UUID_RE)
    expect(id1).not.toBe('0'.repeat(32))
    expect(id2).toMatch(UUID_RE)
    expect(id2).not.toBe('00000000-0000-0000-0000-000000000000')
    expect(id1).not.toBe(id2)
    expect(isValidInboundRequestId('0'.repeat(32))).toBe(false)
    expect(isValidInboundRequestId('00000000-0000-0000-0000-000000000000')).toBe(false)
  })
})