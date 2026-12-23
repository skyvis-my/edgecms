export type SocialProviderId = 'microsoft' | 'google'

type SocialProviderEnv = {
  ENTRA_CLIENT_ID?: string | null
  ENTRA_CLIENT_SECRET?: string | null
  GOOGLE_CLIENT_ID?: string | null
  GOOGLE_CLIENT_SECRET?: string | null
}

/**
 * Providers actually wired in createAuth's socialProviders (both credential
 * halves present). Exposed via GET /api/auth/providers so the sign-in UI only
 * renders buttons that can work, instead of always rendering both and
 * surfacing a server error after click.
 *
 * Kept in its own dependency-free module: `app.ts` imports it while many
 * suites mock `@/auth/auth`, and a pure module loads cleanly under those
 * mocks.
 */
export function getConfiguredSocialProviders(env: SocialProviderEnv): SocialProviderId[] {
  const providers: SocialProviderId[] = []
  if (env.ENTRA_CLIENT_ID && env.ENTRA_CLIENT_SECRET) providers.push('microsoft')
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) providers.push('google')
  return providers
}
