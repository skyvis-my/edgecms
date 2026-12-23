type SessionExpiryDeps = {
  /** Terminate the session (better-auth signOut + local cache cleanup). */
  signOut: () => Promise<unknown>
  /** User-visible notification; must fire exactly once per expiry burst. */
  notify: () => void
  /** Runs after sign-out settles (e.g. redirect to /sign-in). */
  onSignedOut: () => void
  /**
   * R38 P2 (SAAS parity): probe the cookie session before destroying it.
   * A scoped 401 (resource-level denial, stale bearer) with a live session
   * must not hard-sign-out and discard in-flight work. Resolving with
   * truthy `data` means the session is alive; rejection/null is expired.
   */
  probeSession?: () => Promise<{ data: unknown }>
}

/**
 * Deduplicated 401 session-expiry handler.
 *
 * A single expired session typically makes several concurrent queries fail
 * with 401 at once. Without dedupe each failure fires its own toast and
 * signOut round-trip. The returned handler collapses a burst into one
 * notification + one signOut + one redirect, and re-arms after the burst
 * completes so a later (post-re-login) expiry is handled again.
 */
export function createSessionExpiryHandler({
  signOut,
  notify,
  onSignedOut,
  probeSession,
}: SessionExpiryDeps) {
  let inFlight = false

  return () => {
    if (inFlight) return
    inFlight = true
    void (async () => {
      try {
        if (probeSession) {
          const probe = await probeSession().catch(() => ({ data: null }))
          if (probe.data) return
        }
        notify()
        await signOut().catch(() => undefined)
        onSignedOut()
      } finally {
        inFlight = false
      }
    })()
  }
}