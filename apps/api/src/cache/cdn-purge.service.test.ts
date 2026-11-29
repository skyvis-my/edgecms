import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { cdnPurgeService, CF_PURGE_MAX_TAGS_PER_REQUEST } from './cdn-purge.service'
import { getMetric } from '@/observability/metrics'
import type { Env } from '@/env'

/**
 * DEFECT 4 — unconfigured CDN purge must be loud, never silently successful,
 * and the revalidation/CF secrets must never ride a redirect.
 */
let calls: Array<{ url: string; init: RequestInit }> = []

function recordingFetch(responder: (url: string, index: number) => Response) {
  calls = []
  return vi.fn(async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return responder(String(url), calls.length - 1)
  }) as unknown as typeof fetch
}

const okResponse = () => new Response(JSON.stringify({ success: true }), { status: 200 })
const configuredEnv = { CF_API_TOKEN: 'cf-token', CLOUDFLARE_ZONE_ID: 'zone-abc-456' } as Partial<Env>

describe('cdnPurgeService.purgeCloudflareCacheTags — unconfigured state (DEFECT 4)', () => {
  beforeEach(() => {
    calls = []
  })

  it('reports skipped (not success) when both bindings are missing', async () => {
    const fetchImpl = recordingFetch(okResponse)
    const before = getMetric('cdn_purge_skipped_total', {
      reason: 'missing_cf_api_token_and_zone_id',
    })

    const result = await cdnPurgeService.purgeCloudflareCacheTags(
      {},
      ['collection:posts', 'entry:entry-1'],
      fetchImpl
    )

    expect(result.success).toBe(false)
    expect(result.skipped).toBe(true)
    expect(result.outcome).toBe('skipped')
    expect(result.reason).toBe('missing_cf_api_token_and_zone_id')
    expect(result.tagsPurged).toEqual([])
    expect(result.tagsRequested).toBe(2)
    expect(result.requests).toBe(0)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(getMetric('cdn_purge_skipped_total', { reason: 'missing_cf_api_token_and_zone_id' })).toBe(
      before + 1
    )
  })

  it('names the missing binding when only one is configured', async () => {
    const tokenOnly = await cdnPurgeService.purgeCloudflareCacheTags(
      { CF_API_TOKEN: 't' } as Partial<Env>,
      ['collection:posts'],
      recordingFetch(okResponse)
    )
    expect(tokenOnly.success).toBe(false)
    expect(tokenOnly.reason).toBe('missing_cloudflare_zone_id')

    const zoneOnly = await cdnPurgeService.purgeCloudflareCacheTags(
      { CLOUDFLARE_ZONE_ID: 'zone-1' } as Partial<Env>,
      ['collection:posts'],
      recordingFetch(okResponse)
    )
    expect(zoneOnly.success).toBe(false)
    expect(zoneOnly.reason).toBe('missing_cf_api_token')
  })

  it('treats an empty tag list as a real no-op success', async () => {
    const fetchImpl = recordingFetch(okResponse)
    const result = await cdnPurgeService.purgeCloudflareCacheTags(
      configuredEnv,
      [],
      fetchImpl
    )
    expect(result.success).toBe(true)
    expect(result.outcome).toBe('noop')
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('no_tags')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses a zone id that could escape the purge path', async () => {
    const fetchImpl = recordingFetch(okResponse)
    const result = await cdnPurgeService.purgeCloudflareCacheTags(
      { CF_API_TOKEN: 't', CLOUDFLARE_ZONE_ID: 'z/../secrets' } as Partial<Env>,
      ['collection:posts'],
      fetchImpl
    )
    expect(result.success).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toBe('invalid_zone_id')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('cdnPurgeService.purgeCloudflareCacheTags — request shape and chunking', () => {
  it('issues one request with bearer auth and refuses redirects', async () => {
    const fetchImpl = recordingFetch(okResponse)
    const result = await cdnPurgeService.purgeCloudflareCacheTags(
      configuredEnv,
      ['collection:posts', 'entry:entry-1'],
      fetchImpl
    )

    expect(result.success).toBe(true)
    expect(result.outcome).toBe('purged')
    expect(result.tagsPurged).toEqual(['collection:posts', 'entry:entry-1'])
    expect(result.requests).toBe(1)
    expect(calls.length).toBe(1)
    const [call] = calls
    if (!call) throw new Error('expected exactly one recorded fetch call')
    expect(call.url).toBe('https://api.cloudflare.com/client/v4/zones/zone-abc-456/purge_cache')
    expect(call.init.method).toBe('POST')
    expect((call.init.headers as Record<string, string>)['Authorization']).toBe('Bearer cf-token')
    expect(call.init.redirect).toBe('manual')
    expect(JSON.parse(String(call.init.body))).toEqual({
      tags: ['collection:posts', 'entry:entry-1'],
    })
  })

  it('splits tag lists larger than the CF per-request cap', async () => {
    const tags = Array.from({ length: 250 }, (_, i) => `entry:e${i}`)
    const fetchImpl = recordingFetch(okResponse)

    const result = await cdnPurgeService.purgeCloudflareCacheTags(configuredEnv, tags, fetchImpl)

    expect(result.success).toBe(true)
    expect(result.requests).toBe(3)
    expect(calls.length).toBe(3)
    const sizes = calls.map((call) => (JSON.parse(String(call.init.body)).tags as string[]).length)
    expect(sizes).toEqual([
      CF_PURGE_MAX_TAGS_PER_REQUEST,
      CF_PURGE_MAX_TAGS_PER_REQUEST,
      250 - 2 * CF_PURGE_MAX_TAGS_PER_REQUEST,
    ])
    expect(result.tagsPurged.length).toBe(250)
  })

  it('never follows a 3xx away from api.cloudflare.com (token leak guard)', async () => {
    const fetchImpl = recordingFetch(
      () => new Response('', { status: 302, headers: { location: 'https://evil.example.com/collect' } })
    )

    const result = await cdnPurgeService.purgeCloudflareCacheTags(
      configuredEnv,
      ['collection:posts'],
      fetchImpl
    )

    expect(result.success).toBe(false)
    expect(result.outcome).toBe('failed')
    expect(result.tagsPurged).toEqual([])
    expect(result.error).toContain('redirect')
    // Exactly one outbound call: the bearer token never reaches the redirect target.
    expect(calls.length).toBe(1)
    expect(calls[0]?.url).toContain('api.cloudflare.com')
  })

  it('reports partial success when one chunk fails', async () => {
    const tags = Array.from({ length: 150 }, (_, i) => `entry:e${i}`)
    const fetchImpl = recordingFetch((_url, index) =>
      index === 0 ? new Response('Rate limit exceeded', { status: 429 }) : okResponse()
    )

    const result = await cdnPurgeService.purgeCloudflareCacheTags(configuredEnv, tags, fetchImpl)

    expect(result.success).toBe(false)
    expect(result.outcome).toBe('partial')
    expect(result.requests).toBe(2)
    expect(result.tagsPurged.length).toBe(50)
    expect(result.tagsPurged[0]).toBe(`entry:e${CF_PURGE_MAX_TAGS_PER_REQUEST}`)
    expect(result.error).toContain('429')
  })
})

describe('cdnPurgeService.dispatchFrontendRevalidation — secret leak guards (DEFECT 4)', () => {
  const payload = { event: 'entry.published', tags: ['collection:posts'], paths: ['/posts'] }

  it('refuses redirects instead of forwarding the revalidation secret', async () => {
    const fetchImpl = recordingFetch(
      () => new Response('', { status: 301, headers: { location: 'https://attacker.example/' } })
    )

    const result = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://frontend.example.com/api/revalidate',
      payload,
      'revalidate-secret',
      fetchImpl
    )

    expect(result.success).toBe(false)
    expect(result.outcome).toBe('refused')
    expect(result.reason).toBe('redirect_not_followed')
    expect(result.status).toBe(301)
    expect(calls.length).toBe(1)
    expect(calls[0]?.init.redirect).toBe('manual')
    // The secret stayed on the configured host only.
    expect(calls.every((call) => call.url.includes('frontend.example.com'))).toBe(true)
  })

  it('sends the secret to an allowed HTTPS destination with manual redirect', async () => {
    const fetchImpl = recordingFetch(() => new Response('{"revalidated":true}', { status: 200 }))

    const result = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://frontend.example.com/api/revalidate',
      payload,
      'revalidate-secret',
      fetchImpl
    )

    expect(result.success).toBe(true)
    expect(result.outcome).toBe('dispatched')
    expect(result.skipped).toBe(false)
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer revalidate-secret')
    expect(headers['x-revalidate-token']).toBe('revalidate-secret')
    expect(headers['x-edgecms-signature']).toMatch(/^sha256=[a-f0-9]{64}$/)
    expect(calls[0]?.init.redirect).toBe('manual')
  })

  it('applies the outbound destination policy before fetching', async () => {
    const fetchImpl = recordingFetch(() => new Response('nope', { status: 500 }))

    const plainHttp = await cdnPurgeService.dispatchFrontendRevalidation(
      'http://frontend.example.com/api/revalidate',
      payload,
      'secret',
      fetchImpl
    )
    expect(plainHttp.outcome).toBe('refused')
    expect(plainHttp.reason).toBe('invalid_destination')

    const privateHost = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://169.254.169.254/latest/meta-data',
      payload,
      'secret',
      fetchImpl
    )
    expect(privateHost.outcome).toBe('refused')

    const credentialed = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://user:pass@frontend.example.com/api/revalidate',
      payload,
      'secret',
      fetchImpl
    )
    expect(credentialed.outcome).toBe('refused')

    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('keeps the loopback dev escape hatch (http://localhost) but still refuses redirects', async () => {
    const fetchImpl = recordingFetch(
      () => new Response('', { status: 307, headers: { location: 'https://evil.example/' } })
    )
    const result = await cdnPurgeService.dispatchFrontendRevalidation(
      'http://localhost:3000/api/revalidate',
      payload,
      'dev-secret',
      fetchImpl
    )
    expect(calls.length).toBe(1)
    expect(result.outcome).toBe('refused')
    expect(result.reason).toBe('redirect_not_followed')
    expect(result.success).toBe(false)
  })

  it('reports a non-2xx endpoint as failed and a missing URL as skipped', async () => {
    const failing = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://frontend.example.com/api/revalidate',
      payload,
      undefined,
      recordingFetch(() => new Response('Server Error', { status: 500 }))
    )
    expect(failing.success).toBe(false)
    expect(failing.outcome).toBe('failed')
    expect(failing.status).toBe(500)

    const missing = await cdnPurgeService.dispatchFrontendRevalidation(
      undefined,
      payload,
      undefined,
      recordingFetch(okResponse)
    )
    expect(missing.success).toBe(true)
    expect(missing.outcome).toBe('skipped')
    expect(missing.reason).toBe('no_revalidate_url')
  })

  it('swallows transport errors instead of rejecting (publish must not fail)', async () => {
    const throwing = vi.fn(async () => {
      throw new Error('socket hang up')
    }) as unknown as typeof fetch

    const purge = await cdnPurgeService.purgeCloudflareCacheTags(
      configuredEnv,
      ['collection:posts'],
      throwing
    )
    expect(purge.success).toBe(false)
    expect(purge.outcome).toBe('failed')
    expect(purge.error).toContain('socket hang up')

    const revalidation = await cdnPurgeService.dispatchFrontendRevalidation(
      'https://frontend.example.com/api/revalidate',
      { event: 'entry.published', tags: [] },
      'secret',
      throwing
    )
    expect(revalidation.success).toBe(false)
    expect(revalidation.outcome).toBe('failed')
  })
})
