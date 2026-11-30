/**
 * Regression tests: an unconfigured host allowlist must fail closed.
 *
 * WEBHOOK_ALLOWED_HOSTS is optional and absent from every wrangler [vars]
 * block, so with `allowedHosts.length === 0` returning true the declared
 * host-allowlist control was inert in every real deploy. `resolveWebhookDestinationPolicy`
 * now distinguishes:
 * - a deployed environment (declared non-dev ENVIRONMENT marker): an allowlist
 *   with no entries denies, so absence of configuration is never "allow all";
 * - dev/test/local markers, and the unmarked bare-process case env.ts already
 *   treats as local tooling: stay permissive on the allowlist only.
 *
 * The SSRF blocklist itself never becomes permissive, in any environment.
 */

import { describe, expect, it } from 'bun:test'
import {
  parseAllowedWebhookHosts,
  resolveWebhookDestinationPolicy,
  validateWebhookDestination,
} from '../../webhooks/webhook-destination-policy'

const PUBLIC_URL = 'https://hooks.example.com/webhook'

describe('resolveWebhookDestinationPolicy', () => {
  it('denies every host in a deployed env when the allowlist is unset', () => {
    for (const marker of ['production', 'staging']) {
      const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: marker })
      const result = validateWebhookDestination(PUBLIC_URL, policy)
      expect(result.valid).toBe(false)
      if (!result.valid) {
        expect(result.error).toMatch(/allowed host/i)
      }
    }
  })

  it('denies when the allowlist is configured but contains no usable entries', () => {
    for (const raw of ['', '   ', ',,', ' , ']) {
      const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: 'production', WEBHOOK_ALLOWED_HOSTS: raw })
      expect(parseAllowedWebhookHosts(raw)).toEqual([])
      expect(validateWebhookDestination(PUBLIC_URL, policy).valid).toBe(false)
    }
  })

  it('enforces entries once configured in a deployed env', () => {
    const policy = resolveWebhookDestinationPolicy({
      ENVIRONMENT: 'production',
      WEBHOOK_ALLOWED_HOSTS: 'example.com',
    })
    expect(validateWebhookDestination('https://hooks.example.com/webhook', policy).valid).toBe(true)
    expect(validateWebhookDestination('https://evil.test/webhook', policy).valid).toBe(false)
  })

  it('keeps dev/test markers permissive on the allowlist', () => {
    for (const marker of ['development', 'dev', 'local', 'test']) {
      const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: marker })
      expect(validateWebhookDestination(PUBLIC_URL, policy).valid).toBe(true)
    }
  })

  it('treats an unmarked env as a local tooling process, not a deploy', () => {
    expect(validateWebhookDestination(PUBLIC_URL, resolveWebhookDestinationPolicy({})).valid).toBe(true)
    expect(validateWebhookDestination(PUBLIC_URL, resolveWebhookDestinationPolicy(undefined)).valid).toBe(true)
  })

  it('never relaxes the SSRF blocklist in a dev environment', () => {
    const devPolicy = resolveWebhookDestinationPolicy({ ENVIRONMENT: 'development' })
    for (const url of [
      'https://127.0.0.1/hook',
      'https://localhost/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/hook',
      'http://hooks.example.com/hook',
      'https://hooks.example.com:8443/hook',
    ]) {
      expect(validateWebhookDestination(url, devPolicy).valid).toBe(false)
    }
  })

  it('fails closed on a recognised-but-non-dev marker of any spelling', () => {
    for (const marker of ['Prod', 'PRODUCTION', 'preprod']) {
      const policy = resolveWebhookDestinationPolicy({ ENVIRONMENT: marker })
      expect(validateWebhookDestination(PUBLIC_URL, policy).valid).toBe(false)
    }
  })
})

describe('denyWhenAllowlistUnset flag', () => {
  it('leaves a policy without the flag on the legacy permissive path', () => {
    expect(validateWebhookDestination(PUBLIC_URL, { allowedHosts: [] }).valid).toBe(true)
    expect(validateWebhookDestination(PUBLIC_URL).valid).toBe(true)
  })

  it('denies an empty list when the flag is set', () => {
    expect(
      validateWebhookDestination(PUBLIC_URL, { allowedHosts: [], denyWhenAllowlistUnset: true }).valid
    ).toBe(false)
    expect(
      validateWebhookDestination(PUBLIC_URL, { denyWhenAllowlistUnset: true }).valid
    ).toBe(false)
  })

  it('ignores the flag when entries are configured', () => {
    expect(
      validateWebhookDestination(PUBLIC_URL, {
        allowedHosts: ['example.com'],
        denyWhenAllowlistUnset: true,
      }).valid
    ).toBe(true)
  })
})
