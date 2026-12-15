import { resolveApiBasePath } from './api-base-path'

/**
 * 'ready' — the server answered: the instance has users.
 * 'needs-onboarding' — the server answered: the instance is genuinely empty.
 * 'unknown' — the probe could not complete (offline, 5xx, gateway blip,
 *   aborted request, unparseable 2xx). This is "I could not look", and must
 *   never be rendered as an onboarding verdict: doing so replaced the real
 *   sign-in page with a setup redirect for every existing user during any
 *   bootstrap outage.
 */
export type BootstrapOutcome = 'ready' | 'needs-onboarding' | 'unknown'

export type BootstrapStatus = {
  outcome: BootstrapOutcome
  needsOnboarding: boolean
  userCount: number
}

function unknownBootstrapStatus(): BootstrapStatus {
  return { outcome: 'unknown', needsOnboarding: false, userCount: 0 }
}

export async function getBootstrapStatus(
  fetchImpl: typeof fetch = fetch
): Promise<BootstrapStatus> {
  try {
    const response = await fetchImpl(`${resolveApiBasePath()}/bootstrap/status`, {
      method: 'GET',
      credentials: 'include',
    })

    if (!response.ok) {
      // A failed probe is an outage signal, not an answer. Fail CLOSED to
      // 'unknown' (sign-in stays reachable) rather than open to onboarding;
      // first-run stays reachable via the confirmed 200 path and the explicit
      // 'set up this instance' affordance on the sign-in page.
      return unknownBootstrapStatus()
    }

    // A 2xx with an unparseable body (proxy error page, truncated stream) is
    // still 'could not look'.
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      return unknownBootstrapStatus()
    }
    if (typeof payload !== 'object' || payload === null) {
      return unknownBootstrapStatus()
    }

    const { needsOnboarding, userCount } = payload as Partial<BootstrapStatus>
    const hasUserCount = typeof userCount === 'number' && Number.isFinite(userCount)
    if (typeof needsOnboarding !== 'boolean' && !hasUserCount) {
      // 200 with no usable fields: unknown, not an empty instance.
      return unknownBootstrapStatus()
    }

    const resolvedUserCount = hasUserCount ? userCount : 0
    const resolvedNeedsOnboarding =
      typeof needsOnboarding === 'boolean' ? needsOnboarding : resolvedUserCount === 0

    return {
      outcome: resolvedNeedsOnboarding ? 'needs-onboarding' : 'ready',
      needsOnboarding: resolvedNeedsOnboarding,
      userCount: resolvedUserCount,
    }
  } catch {
    return unknownBootstrapStatus()
  }
}
