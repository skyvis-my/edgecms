import { describe, expect, it } from 'bun:test'
import {
  parseAllowedWebhookHosts,
  validateWebhookDestination,
  resolveWebhookDestinationPolicy,
} from '../../webhooks/webhook-destination-policy'

describe('webhook-destination-policy', () => {
  describe('validateWebhookDestination', () => {
    function expectRejectionsForPrivateNetwork(urls: string[]) {
      for (const url of urls) {
        const result = validateWebhookDestination(url)
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      }
    }

    describe('valid destinations', () => {
      it('accepts a valid HTTPS URL', () => {
        const result = validateWebhookDestination('https://example.com/webhook')
        expect(result).toEqual({ valid: true })
      })

      it('accepts a valid HTTPS URL with path and query', () => {
        const result = validateWebhookDestination(
          'https://hooks.example.com/receive?token=abc123'
        )
        expect(result).toEqual({ valid: true })
      })

      it('accepts HTTPS on port 443 explicitly', () => {
        const result = validateWebhookDestination('https://example.com:443/webhook')
        expect(result).toEqual({ valid: true })
      })

      it('accepts public IPv4 addresses over HTTPS', () => {
        const result = validateWebhookDestination('https://8.8.8.8/webhook')
        expect(result).toEqual({ valid: true })
      })

      it('accepts subdomain URLs', () => {
        const result = validateWebhookDestination('https://api.hooks.example.com/v1/webhook')
        expect(result).toEqual({ valid: true })
      })
    })

    describe('protocol validation', () => {
      it('rejects HTTP URLs', () => {
        const result = validateWebhookDestination('http://example.com/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('HTTPS')
        }
      })

      it('rejects FTP URLs', () => {
        const result = validateWebhookDestination('ftp://example.com/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('HTTPS')
        }
      })
    })

    describe('URL format validation', () => {
      it('rejects invalid URL format', () => {
        const result = validateWebhookDestination('not-a-url')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('Invalid URL')
        }
      })

      it('rejects empty string', () => {
        const result = validateWebhookDestination('')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('Invalid URL')
        }
      })
    })

    describe('embedded credentials', () => {
      it('rejects URLs with username and password', () => {
        const result = validateWebhookDestination('https://user:pass@example.com/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('credentials')
        }
      })

      it('rejects URLs with only username', () => {
        const result = validateWebhookDestination('https://user@example.com/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('credentials')
        }
      })
    })

    describe('port validation', () => {
      it('rejects non-standard HTTPS ports', () => {
        const result = validateWebhookDestination('https://example.com:8443/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('port')
        }
      })

      it('rejects port 80', () => {
        const result = validateWebhookDestination('https://example.com:80/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('port')
        }
      })

      it('accepts default port (no port specified)', () => {
        const result = validateWebhookDestination('https://example.com/webhook')
        expect(result).toEqual({ valid: true })
      })
    })

    describe('private IPv4 addresses', () => {
      it('rejects localhost (127.0.0.1)', () => {
        const result = validateWebhookDestination('https://127.0.0.1/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects 127.x.x.x range', () => {
        const result = validateWebhookDestination('https://127.0.0.2/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects 10.x.x.x private range', () => {
        const result = validateWebhookDestination('https://10.0.0.1/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects 192.168.x.x private range', () => {
        const result = validateWebhookDestination('https://192.168.1.1/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects 172.16-31.x.x private range', () => {
        expectRejectionsForPrivateNetwork([
          'https://172.16.0.1/webhook',
          'https://172.20.0.1/webhook',
          'https://172.31.255.255/webhook',
        ])
      })

      it('rejects link-local 169.254.x.x', () => {
        const result = validateWebhookDestination('https://169.254.1.1/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })
    })

    describe('private IPv6 addresses', () => {
      it('rejects ::1 (IPv6 loopback)', () => {
        const result = validateWebhookDestination('https://[::1]/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects fc00::/7 unique local addresses', () => {
        expectRejectionsForPrivateNetwork([
          'https://[fc00::1]/webhook',
          'https://[fd12:3456:789a::1]/webhook',
        ])
      })

      it('rejects fe80:: link-local addresses', () => {
        const result = validateWebhookDestination('https://[fe80::1]/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects IPv4-mapped IPv6 loopback addresses', () => {
        const result = validateWebhookDestination('https://[::ffff:127.0.0.1]/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects IPv4-mapped private IPv6 addresses', () => {
        expectRejectionsForPrivateNetwork([
          'https://[::ffff:10.0.0.1]/webhook',
          'https://[::ffff:192.168.1.5]/webhook',
          'https://[::ffff:172.16.0.10]/webhook',
          'https://[::ffff:169.254.1.1]/webhook',
        ])
      })
    })

    describe('local hostnames', () => {
      it('rejects trailing-dot local hostnames (ticket 46)', () => {
        for (const url of [
          'https://localhost./webhook',
          'https://foo.local./webhook',
          'https://foo.internal./webhook',
          'https://localhost.localdomain/webhook',
          'https://nas.localdomain/webhook',
          'https://broadcasthost/webhook',
        ]) {
          const result = validateWebhookDestination(url)
          expect(result.valid).toBe(false)
          if (!result.valid) {
            expect(result.error).toContain('private network')
          }
        }
      })

      it('matches a trailing-dot FQDN against the allowlist (ticket 46)', () => {
        const dotted = validateWebhookDestination('https://example.com./webhook', {
          allowedHosts: ['example.com'],
        })
        expect(dotted).toEqual({ valid: true })

        const dottedAllowed = validateWebhookDestination('https://example.com/webhook', {
          allowedHosts: ['example.com.'],
        })
        expect(dottedAllowed).toEqual({ valid: true })
      })

      it('rejects localhost hostname', () => {
        const result = validateWebhookDestination('https://localhost/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects .local domains', () => {
        const result = validateWebhookDestination('https://myhost.local/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })

      it('rejects .internal domains', () => {
        const result = validateWebhookDestination('https://service.internal/webhook')
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('private network')
        }
      })
    })

    describe('allowed hosts policy', () => {
      it('allows URL when no policy is specified', () => {
        const result = validateWebhookDestination('https://any-domain.com/webhook')
        expect(result).toEqual({ valid: true })
      })

      it('allows URL when host matches allowed list', () => {
        const result = validateWebhookDestination('https://example.com/webhook', {
          allowedHosts: ['example.com'],
        })
        expect(result).toEqual({ valid: true })
      })

      it('allows subdomain when parent domain is in allowed list', () => {
        const result = validateWebhookDestination('https://hooks.example.com/webhook', {
          allowedHosts: ['example.com'],
        })
        expect(result).toEqual({ valid: true })
      })

      it('allows URL when wildcard host matches', () => {
        const result = validateWebhookDestination('https://api.example.com/webhook', {
          allowedHosts: ['*.example.com'],
        })
        expect(result).toEqual({ valid: true })
      })

      it('rejects URL when host is not in allowed list', () => {
        const result = validateWebhookDestination('https://evil.net/webhook', {
          allowedHosts: ['example.com'],
        })
        expect(result.valid).toBe(false)
        if (!result.valid) {
          expect(result.error).toContain('allowed host')
        }
      })

      it('allows any host when allowedHosts is empty array', () => {
        const result = validateWebhookDestination('https://any-domain.com/webhook', {
          allowedHosts: [],
        })
        expect(result).toEqual({ valid: true })
      })

      it('performs case-insensitive host matching', () => {
        const result = validateWebhookDestination('https://EXAMPLE.COM/webhook', {
          allowedHosts: ['example.com'],
        })
        expect(result).toEqual({ valid: true })
      })
    })
  })

  describe('parseAllowedWebhookHosts', () => {
    it('returns empty array for undefined input', () => {
      expect(parseAllowedWebhookHosts(undefined)).toEqual([])
    })

    it('returns empty array for empty string', () => {
      expect(parseAllowedWebhookHosts('')).toEqual([])
    })

    it('parses single host', () => {
      const result = parseAllowedWebhookHosts('example.com')
      expect(result).toEqual(['example.com'])
    })

    it('parses comma-separated hosts', () => {
      const result = parseAllowedWebhookHosts('example.com,hooks.io,api.dev')
      expect(result).toHaveLength(3)
      expect(result).toContain('example.com')
      expect(result).toContain('hooks.io')
      expect(result).toContain('api.dev')
    })

    it('trims whitespace from entries', () => {
      const result = parseAllowedWebhookHosts(' example.com , hooks.io ')
      expect(result).toEqual(['example.com', 'hooks.io'])
    })

    it('filters out empty entries', () => {
      const result = parseAllowedWebhookHosts('example.com,,hooks.io,')
      expect(result).toEqual(['example.com', 'hooks.io'])
    })

    it('normalizes hosts to lowercase', () => {
      const result = parseAllowedWebhookHosts('EXAMPLE.COM,Hooks.IO')
      expect(result).toEqual(['example.com', 'hooks.io'])
    })

    it('handles wildcard hosts by stripping *. prefix', () => {
      const result = parseAllowedWebhookHosts('*.example.com')
      expect(result).toEqual(['example.com'])
    })

    it('handles mixed wildcard and plain hosts', () => {
      const result = parseAllowedWebhookHosts('*.example.com,hooks.io')
      expect(result).toEqual(['example.com', 'hooks.io'])
    })
  })
})

describe('validateWebhookDestination SSRF blocklist (ported regression tables)', () => {
  const blockedUrls = [
    'https://0.0.0.0/hook',
    'https://0.1.2.3/hook',
    'https://100.64.1.1/hook',
    'https://100.127.255.254/hook',
    'https://192.0.2.1/hook',
    'https://198.18.0.1/hook',
    'https://198.51.100.1/hook',
    'https://203.0.113.1/hook',
    'https://224.0.0.1/hook',
    'https://240.0.0.1/hook',
    'https://255.255.255.255/hook',
    // Non-dotted IPv4 literals
    'https://2130706433/hook', // 127.0.0.1
    'https://0x7f000001/hook',
    'https://0177.0.0.1/hook',
    'https://127.1/hook',
    // IPv6
    'https://[::]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:8.8.8.8]/hook', // mapped form refused wholesale
    'https://[::7f00:1]/hook', // hex IPv4-mapped loopback
    'https://[fc00::1]/hook',
    'https://[fec0::1]/hook',
    'https://[2001:db8::1]/hook',
    'https://foo.localhost/hook',
  ]

  for (const url of blockedUrls) {
    it(`blocks ${url}`, () => {
      const result = validateWebhookDestination(url)
      expect(result.valid).toBe(false)
    })
  }

  const allowedUrls = [
    'https://8.8.8.8/hook',
    'https://100.63.255.255/hook', // just below CGNAT
    'https://100.128.0.1/hook', // just above CGNAT
    'https://172.32.0.1/hook', // just above private 172.16/12
    'https://[2606:4700::1111]/hook',
  ]

  for (const url of allowedUrls) {
    it(`allows ${url}`, () => {
      const result = validateWebhookDestination(url)
      expect(result.valid).toBe(true)
    })
  }
})

describe('resolveWebhookDestinationPolicy', () => {
  it('denies when allowlist unset in a declared non-dev environment', () => {
    const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: 'production' })
    expect(policy.denyWhenAllowlistUnset).toBe(true)
    expect(validateWebhookDestination('https://example.com/hook', policy).valid).toBe(false)
  })

  it('allows when allowlist unset in a dev environment', () => {
    const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: 'development' })
    expect(policy.denyWhenAllowlistUnset).toBe(false)
    expect(validateWebhookDestination('https://example.com/hook', policy).valid).toBe(true)
  })

  it('allows when allowlist unset and no environment is declared', () => {
    const policy = resolveWebhookDestinationPolicy({})
    expect(policy.denyWhenAllowlistUnset).toBe(false)
    expect(validateWebhookDestination('https://example.com/hook', policy).valid).toBe(true)
  })

  it('parses WEBHOOK_ALLOWED_HOSTS into the policy', () => {
    const policy = resolveWebhookDestinationPolicy({
      ENVIRONMENT: 'production',
      WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com',
    })
    expect(policy.allowedHosts).toEqual(['hooks.example.com'])
    expect(validateWebhookDestination('https://hooks.example.com/hook', policy).valid).toBe(true)
    expect(validateWebhookDestination('https://evil.example.com/hook', policy).valid).toBe(false)
  })
})
