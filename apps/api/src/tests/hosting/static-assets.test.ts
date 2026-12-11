import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStaticAssetsFetcher } from '@/hosting/bindings/static-assets'

const distDir = mkdtempSync(join(tmpdir(), 'edgecms-static-assets-'))
writeFileSync(join(distDir, 'index.html'), '<html>admin</html>')

afterAll(() => {
  rmSync(distDir, { recursive: true, force: true })
})

describe('createStaticAssetsFetcher security headers', () => {
  it('serves the SPA with CSP and baseline security headers', async () => {
    const fetcher = createStaticAssetsFetcher(distDir)
    const res = await fetcher.fetch(new Request('http://localhost/'))

    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(res.headers.get('permissions-policy')).toContain('camera=()')
  })
})
