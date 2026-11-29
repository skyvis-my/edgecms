type SessionExpiryDeps = {
  /** Terminate the session (better-auth signOut + local cache cleanup). */
  signOut: () => Promise<unknown>
  /** User-visible notification; must fire exactly once per expiry burst. */
  notify: () => void
  /** Runs after sign-out settles (e.g. redirect to /sign-in). */
  onSignedOut: () => void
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
export function createSessionExpiryHandler({ signOut, notify, onSignedOut }: SessionExpiryDeps) {
  let inFlight = false

  return () => {
    if (inFlight) return
    inFlight = true
    notify()
    signOut()
      .catch(() => undefined)
      .then(() => {
        onSignedOut()
      })
      .finally(() => {
        inFlight = false
      })
  }
}