/**
 * Regression tests: webhook destination SSRF policy.
 *
 * Covers the audit gaps: 0.0.0.0/0.x, CGNAT 100.64.0.0/10, IPv6 :: and
 * IPv4-mapped forms, and non-dotted IPv4 literals (decimal/hex/octal).
 */

import { describe, expect, it } from 'bun:test'
import { validateWebhookDestination } from './webhook-destination-policy'

describe('validateWebhookDestination SSRF blocklist', () => {
  const blockedUrls = [
    'https://0.0.0.0/hook',
    'https://0.1.2.3/hook',
    'https://10.0.0.5/hook',
    'https://100.64.1.1/hook',
    'https://100.127.255.254/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://172.16.0.1/hook',
    'https://172.31.255.255/hook',
    'https://192.168.1.1/hook',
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
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:10.0.0.1]/hook',
    'https://[::ffff:8.8.8.8]/hook', // mapped form refused wholesale
    'https://[::7f00:1]/hook', // hex IPv4-mapped loopback
    'https://[fc00::1]/hook',
    'https://[fd12:3456::1]/hook',
    'https://[fe80::1]/hook',
    'https://[fec0::1]/hook',
    'https://[2001:db8::1]/hook',
    // Local hostnames
    'https://localhost/hook',
    'https://foo.localhost/hook',
    'https://printer.local/hook',
    'https://metadata.google.internal/hook',
    'https://db.internal/hook',
  ]

  for (const url of blockedUrls) {
    it(`blocks ${url}`, () => {
      const result = validateWebhookDestination(url)
      expect(result.valid).toBe(false)
    })
  }

  const allowedUrls = [
    'https://example.com/webhook',
    'https://8.8.8.8/hook',
    'https://1.1.1.1/hook',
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

  it('still enforces the allowed-host list', () => {
    expect(
      validateWebhookDestination('https://evil.com/hook', { allowedHosts: ['example.com'] }).valid
    ).toBe(false)
    expect(
      validateWebhookDestination('https://api.example.com/hook', { allowedHosts: ['example.com'] })
        .valid
    ).toBe(true)
  })

  it('still rejects non-HTTPS, credentials, and non-standard ports', () => {
    expect(validateWebhookDestination('http://example.com/hook').valid).toBe(false)
    expect(validateWebhookDestination('https://user:pass@example.com/hook').valid).toBe(false)
    expect(validateWebhookDestination('https://example.com:8443/hook').valid).toBe(false)
  })
})