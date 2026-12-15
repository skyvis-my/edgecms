import { afterEach, describe, expect, it, vi } from 'bun:test'
import { Route } from './sign-in'

type BeforeLoad = (ctx: never) => Promise<unknown> | unknown
const beforeLoad = Route.options.beforeLoad as unknown as BeforeLoad

/**
 * sign-in beforeLoad decision matrix for the bootstrap probe.
 *
 * The defect this pins: any non-2xx /offline response used to resolve to
 * `{ needsOnboarding: true }`, so during a bootstrap outage the sign-in page
 * was replaced by a redirect to `/sign-up?onboarding=true` — "I could not
 * look" was rendered as "this instance needs onboarding" for every existing
 * user. A genuinely empty instance must STILL redirect (first-run must stay
 * reachable), and an outage must NOT.
 */
describe('sign-in bootstrap gate', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function stubFetch(response: Response) {
    globalThis.fetch = vi.fn(async () => response) as unknown as typeof fetch
  }

  it('does NOT redirect an outage (500) to the onboarding sign-up page', async () => {
    stubFetch(new Response('gateway boom', { status: 500 }))

    const context = await beforeLoad({} as never)

    // No redirect thrown at all: the sign-in page itself stays reachable.
    expect(context).toBeInstanceOf(Object)
    expect((context as { bootstrapUnavailable?: boolean }).bootstrapUnavailable).toBe(true)
  })

  it('still redirects a genuinely empty instance to onboarding sign-up', async () => {
    stubFetch(
      new Response(JSON.stringify({ needsOnboarding: true, userCount: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    let thrown: unknown = null
    try {
      await beforeLoad({} as never)
    } catch (error) {
      thrown = error
    }

    // TanStack `redirect` throws a Response-like redirect; prove destination.
    const asResponse = thrown as Response & { options?: { to?: string } }
    expect(asResponse).toBeInstanceOf(Response)
    expect(String(asResponse.headers?.get?.('location') ?? asResponse.options?.to ?? '')).toContain(
      '/sign-up'
    )
  })

  it('renders sign-in normally when the probe succeeds with users present', async () => {
    stubFetch(
      new Response(JSON.stringify({ needsOnboarding: false, userCount: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    const context = await beforeLoad({} as never)

    expect((context as { bootstrapUnavailable?: boolean }).bootstrapUnavailable).toBe(false)
  })
})
