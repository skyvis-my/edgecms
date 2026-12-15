import { describe, expect, it, vi } from 'bun:test'
import { getBootstrapStatus } from './bootstrap'

describe('getBootstrapStatus', () => {
  it('returns onboarding required when API reports zero users', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ needsOnboarding: true, userCount: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )

    await expect(getBootstrapStatus(fetchMock as typeof fetch)).resolves.toEqual({
      outcome: 'needs-onboarding',
      needsOnboarding: true,
      userCount: 0,
    })
  })

  // REPLACED assertion (was: 'falls back to onboarding required when request
  // fails' expecting { needsOnboarding: true, userCount: 0 } for a 500).
  // The pinned behaviour is the defect: a 5xx/offline probe is "I could not
  // look", not "I found no users". Returning needsOnboarding:true turns any
  // bootstrap blip into a redirect that hides the real sign-in page from every
  // existing user. This replacement is strictly stronger: it pins BOTH that
  // the outage is classified as 'unknown' AND that the onboarding verdict is
  // affirmatively absent (needsOnboarding === false), so a consumer gating on
  // either field cannot reproduce the old behavior.
  it('classifies a 5xx as unknown and never as an onboarding verdict', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 500 }))

    const status = await getBootstrapStatus(fetchMock as typeof fetch)

    expect(status.outcome).toBe('unknown')
    expect(status.needsOnboarding).toBe(false)
    expect(status).not.toEqual({ outcome: 'needs-onboarding', needsOnboarding: true, userCount: 0 })
  })

  it('classifies a transport failure (fetch throws) as unknown', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })

    const status = await getBootstrapStatus(fetchMock as typeof fetch)

    expect(status.outcome).toBe('unknown')
    expect(status.needsOnboarding).toBe(false)
  })

  it('classifies an aborted request as unknown, not onboarding', async () => {
    const fetchMock = vi.fn(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError')
    })

    const status = await getBootstrapStatus(fetchMock as typeof fetch)

    expect(status.outcome).toBe('unknown')
    expect(status.needsOnboarding).toBe(false)
  })

  it('classifies an unparseable 2xx body as unknown instead of assuming an empty instance', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('<html>proxy error</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })
    )

    const status = await getBootstrapStatus(fetchMock as typeof fetch)

    expect(status.outcome).toBe('unknown')
    expect(status.needsOnboarding).toBe(false)
  })

  it('returns ready with user count when the API confirms an onboarded instance', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ needsOnboarding: false, userCount: 7 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )

    await expect(getBootstrapStatus(fetchMock as typeof fetch)).resolves.toEqual({
      outcome: 'ready',
      needsOnboarding: false,
      userCount: 7,
    })
  })

  it('accepts the anonymous shape (boolean only, userCount omitted)', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ needsOnboarding: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )

    const status = await getBootstrapStatus(fetchMock as typeof fetch)

    expect(status.outcome).toBe('ready')
    expect(status.needsOnboarding).toBe(false)
  })
})
