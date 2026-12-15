import { isDevEnvironment, type Env } from '@/env'

/**
 * Accepted residual (re-confirmed 2026-12-14): this policy validates the
 * destination hostname at request-build time. Workers `fetch` resolves
 * DNS again at connect time with no pin-to-validated-IP API, so a public
 * hostname that rebinds to a private address between validation and
 * connect (or across retries) is not closable from this layer. Mitigations
 * in force: literal private/loopback/CGNAT hosts refused, HTTPS-only,
 * allowlist-gated by environment. Closing the residual needs a
 * resolver-pinning transport (e.g. a Durable Object TCP dialer), which
 * is tracked as future hardening, not silently assumed solved.
 */

export type WebhookDestinationPolicy = {
  allowedHosts?: string[]
  denyWhenAllowlistUnset?: boolean
}

type ValidationResult = { valid: true } | { valid: false; error: string }

function normalizeHost(hostname: string): string {
  const lowered = hostname.trim().toLowerCase()
  if (lowered.startsWith('[') && lowered.endsWith(']')) {
    return lowered.slice(1, -1)
  }
  // Ticket 46: a single trailing root dot is the same host ("localhost.",
  // "foo.local.", "example.com."). Stripping it here keeps local-name
  // checks un-bypassable and lets dotted FQDNs match allowlist entries.
  return lowered.endsWith('.') ? lowered.slice(0, -1) : lowered
}

function normalizeAllowedHost(hostname: string): string | null {
  const trimmed = hostname.trim().toLowerCase()
  if (!trimmed) return null
  const withoutWildcard = trimmed.startsWith('*.') ? trimmed.slice(2) : trimmed
  const normalized = normalizeHost(withoutWildcard)
  return normalized.length > 0 ? normalized : null
}

function isAllowedHost(
  hostname: string,
  allowedHosts: string[],
  denyWhenAllowlistUnset: boolean
): boolean {
  // An allowlist with no entries carries no information, so the only safe
  // reading of it is "nothing may be called".
  if (allowedHosts.length === 0) return !denyWhenAllowlistUnset
  const normalizedHost = normalizeHost(hostname)
  return allowedHosts.some((allowedHost) => {
    const normalizedAllowed = normalizeAllowedHost(allowedHost)
    if (!normalizedAllowed) return false
    return (
      normalizedHost === normalizedAllowed || normalizedHost.endsWith(`.${normalizedAllowed}`)
    )
  })
}

/**
 * Parse an IPv4 literal into a 32-bit number. Accepts dotted quad as well as
 * non-dotted numeric forms (decimal `2130706433`, hex `0x7f000001`, octal
 * `0177.0.0.1`, mixed radix parts) so SSRF checks cannot be bypassed with
 * alternative IPv4 encodings. Returns null for non-IP hostnames.
 */
function parseIpv4Literal(host: string): number | null {
  if (!host || host.includes(':')) return null
  const parts = host.split('.')
  if (parts.length === 0 || parts.length > 4) return null
  const values: number[] = []
  for (const part of parts) {
    let value: number
    if (/^0x[0-9a-f]+$/i.test(part)) {
      value = Number.parseInt(part, 16)
    } else if (/^0[0-7]+$/.test(part)) {
      value = Number.parseInt(part, 8)
    } else if (/^\d+$/.test(part)) {
      value = Number.parseInt(part, 10)
    } else {
      return null
    }
    if (!Number.isFinite(value) || value < 0) return null
    values.push(value)
  }
  // WHATWG-style combination: leading parts are octets, the last part fills
  // the remaining bytes (e.g. `127.1` === 127.0.0.1).
  for (let i = 0; i < values.length - 1; i++) {
    if ((values[i] as number) > 255) return null
  }
  const last = values[values.length - 1] as number
  if (last >= 256 ** (5 - values.length)) return null
  let ip = last
  for (let i = 0; i < values.length - 1; i++) {
    ip += (values[i] as number) * 256 ** (3 - i)
  }
  return ip >>> 0
}

function ipv4InCidr(ip: number, base: string, prefixBits: number): boolean {
  const baseIp = parseIpv4Literal(base)
  if (baseIp === null) return false
  const shift = 32 - prefixBits
  return (ip >>> shift) === (baseIp >>> shift)
}

/** All private, loopback, link-local, CGNAT, documentation, multicast and reserved IPv4 ranges. */
function isBlockedIpv4(ip: number): boolean {
  return (
    ipv4InCidr(ip, '0.0.0.0', 8) || // "this network" (incl. 0.0.0.0)
    ipv4InCidr(ip, '10.0.0.0', 8) ||
    ipv4InCidr(ip, '100.64.0.0', 10) || // CGNAT
    ipv4InCidr(ip, '127.0.0.0', 8) ||
    ipv4InCidr(ip, '169.254.0.0', 16) ||
    ipv4InCidr(ip, '172.16.0.0', 12) ||
    ipv4InCidr(ip, '192.0.0.0', 24) ||
    ipv4InCidr(ip, '192.0.2.0', 24) || // TEST-NET-1
    ipv4InCidr(ip, '192.88.99.0', 24) || // 6to4 relay anycast
    ipv4InCidr(ip, '192.168.0.0', 16) ||
    ipv4InCidr(ip, '198.18.0.0', 15) || // benchmarking
    ipv4InCidr(ip, '198.51.100.0', 24) || // TEST-NET-2
    ipv4InCidr(ip, '203.0.113.0', 24) || // TEST-NET-3
    ipv4InCidr(ip, '224.0.0.0', 4) || // multicast
    ipv4InCidr(ip, '240.0.0.0', 4) // reserved (incl. 255.255.255.255)
  )
}

/**
 * Expand an IPv6 literal (including `::` compression, embedded IPv4 tails and
 * zone IDs) into eight 16-bit groups. Returns null when unparseable.
 */
function parseIpv6Literal(host: string): number[] | null {
  let addr = host.split('%')[0] as string // strip zone id
  if (!addr.includes(':')) return null

  // Convert an embedded dotted IPv4 tail (::ffff:127.0.0.1) into two groups.
  const lastColon = addr.lastIndexOf(':')
  const tail = addr.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIpv4Literal(tail)
    if (v4 === null) return null
    addr =
      addr.slice(0, lastColon + 1) +
      ((v4 >>> 16) & 0xffff).toString(16) +
      ':' +
      (v4 & 0xffff).toString(16)
  }

  const doubleColonCount = addr.split('::').length - 1
  if (doubleColonCount > 1) return null
  const parseGroups = (section: string): number[] | null => {
    if (section === '') return []
    const groups: number[] = []
    for (const part of section.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
      groups.push(Number.parseInt(part, 16))
    }
    return groups
  }

  let groups: number[]
  if (doubleColonCount === 1) {
    const [headRaw, tailRaw] = addr.split('::') as [string, string]
    const head = parseGroups(headRaw)
    const tailGroups = parseGroups(tailRaw)
    if (!head || !tailGroups) return null
    const fill = 8 - head.length - tailGroups.length
    if (fill < 0) return null
    groups = [...head, ...Array(fill).fill(0), ...tailGroups]
  } else {
    const parsed = parseGroups(addr)
    if (!parsed || parsed.length !== 8) return null
    groups = parsed
  }
  return groups.length === 8 ? groups : null
}

function isBlockedIpv6(groups: number[]): boolean {
  const g = groups as [number, number, number, number, number, number, number, number]
  const embeddedIpv4 = ((g[6] as number) << 16) | (g[7] as number)
  const firstFiveZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
  // :: (unspecified) and ::1 (loopback)
  if (g.every((group) => group === 0)) return true
  if (firstFiveZero && g[5] === 0 && embeddedIpv4 === 1) return true
  // IPv4-mapped ::ffff:0:0/96 — refuse the whole form, never trust the tail.
  if (firstFiveZero && g[5] === 0xffff) return true
  // IPv4-compatible ::a.b.c.d (deprecated) — validate the embedded address.
  if (firstFiveZero && g[5] === 0 && embeddedIpv4 !== 0 && isBlockedIpv4(embeddedIpv4)) return true
  if (((g[0] as number) & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if (((g[0] as number) & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if (((g[0] as number) & 0xffc0) === 0xfec0) return true // fec0::/10 site-local (deprecated)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 documentation
  if (((g[0] as number) & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g[0] === 0x0100 && g[1] === 0) return true // 100::/64 discard-only
  if (g[0] === 0x2001 && g[1] === 0) return true // 2001:0::/32 Teredo (embeds an IPv4)
  if (g[0] === 0x2002) return true // 2002::/16 6to4 (embeds an IPv4)
  // 64:ff9b::/96 NAT64 well-known prefix: refuse when the embedded IPv4 is
  // itself blocked; 64:ff9b:1::/48 local-use NAT64 refused wholesale.
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    isBlockedIpv4(embeddedIpv4)
  )
    return true
  return false
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const normalizedHost = normalizeHost(hostname)
  const isLocalHost =
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost === 'localhost.localdomain' ||
    normalizedHost.endsWith('.localdomain') ||
    normalizedHost === 'broadcasthost' ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    normalizedHost === 'lan' ||
    normalizedHost.endsWith('.lan')

  if (isLocalHost) return true

  const ipv4 = parseIpv4Literal(normalizedHost)
  if (ipv4 !== null) return isBlockedIpv4(ipv4)

  if (normalizedHost.includes(':')) {
    const groups = parseIpv6Literal(normalizedHost)
    // Fail closed on unparseable IPv6 literals.
    if (!groups) return true
    return isBlockedIpv6(groups)
  }

  return false
}

export function parseAllowedWebhookHosts(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((value) => normalizeAllowedHost(value))
    .filter((value): value is string => Boolean(value))
}

/**
 * Build the destination policy from worker bindings.
 *
 * An allowlist is only a control if an absent one blocks: in a deployed
 * environment (one that declares a non-dev `ENVIRONMENT` marker, the same value
 * `isDevEnvironment` reads) no entries means no destination is permitted, so a
 * deploy that forgot WEBHOOK_ALLOWED_HOSTS fails closed instead of silently
 * allowing every public host.
 *
 * An env with NO marker at all stays permissive. That is deliberate and is the
 * convention env.ts already uses for bare processes (`relaxesBindingValidation`
 * treats an absent marker as a unit test or local tooling run rather than a
 * deploy); every wrangler vars block in this repo declares a marker, so real
 * deploys never take this branch. Tightening it to deny-on-unknown needs the
 * whole env-marker trust surface to agree, which is owner-gated.
 *
 * Never grants a private/loopback destination: `isPrivateOrLocalHost`, HTTPS
 * only, credentials and non-standard ports are refused in every environment.
 */
export function resolveWebhookDestinationPolicy(
  env: Partial<Env> | undefined
): WebhookDestinationPolicy {
  const declaresEnvironment = (env?.ENVIRONMENT ?? '').trim().length > 0
  return {
    allowedHosts: parseAllowedWebhookHosts(env?.WEBHOOK_ALLOWED_HOSTS),
    denyWhenAllowlistUnset: declaresEnvironment && !isDevEnvironment(env),
  }
}

export function validateWebhookDestination(
  url: string,
  policy: WebhookDestinationPolicy = {}
): ValidationResult {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') {
      return { valid: false, error: 'Webhook URL must use HTTPS protocol' }
    }

    if (parsed.username || parsed.password) {
      return { valid: false, error: 'Webhook URL must not include embedded credentials' }
    }

    if (parsed.port && parsed.port !== '443') {
      return { valid: false, error: 'Webhook URL must use standard HTTPS port 443' }
    }

    if (isPrivateOrLocalHost(parsed.hostname)) {
      return { valid: false, error: 'Webhook URL must not target local or private network hosts' }
    }

    // Non-standard IPv4 encodings (single-integer, hex/octal parts, short
    // forms) are refused wholesale, even when they decode to a public
    // address. Legitimate webhook URLs use dotted quads or names. WHATWG URL
    // parsing normalises integer/hex IPv4 hosts to dotted quad, so the
    // encoding check must run on the raw authority, not parsed.hostname.
    const rawHost = url.match(/^https:\/\/(?:[^\/@]*@)?(\[[^\]]+\]|[^\/:?#]+)/i)?.[1] ?? ''
    const normalizedRawHost = normalizeHost(rawHost)
    if (
      parseIpv4Literal(normalizedRawHost) !== null &&
      !/^\d+\.\d+\.\d+\.\d+$/.test(normalizedRawHost)
    ) {
      return { valid: false, error: 'Webhook URL must not target local or private network hosts' }
    }

    const allowedHosts = policy.allowedHosts ?? []
    if (!isAllowedHost(parsed.hostname, allowedHosts, policy.denyWhenAllowlistUnset === true)) {
      return {
        valid: false,
        error: 'Webhook URL host is not in the configured allowed host list',
      }
    }

    return { valid: true }
  } catch {
    return { valid: false, error: 'Invalid URL format' }
  }
}
