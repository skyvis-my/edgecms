/**
 * Round-5 lane d3 — `/change-password` must revoke the account's other sessions
 * without the caller asking for it.
 *
 * better-auth@1.7.7 `dist/api/routes/update-user.mjs:160,174` reads
 * `revokeOtherSessions` from the REQUEST BODY and has no server-side option
 * (`emailAndPassword.revokeSessionsOnPasswordReset` only covers the reset
 * path, dist/api/routes/password.mjs:169). With no call site anywhere in
 * `apps/` or `packages/` passing the flag, a hijacker holding a second cookie
 * session survived the victim's password change for the full 7-day session
 * life. The fix is a server-side `hooks.after`, so the guarantee does not
 * depend on client politeness.
 *
 * Runs against a real SQLite-backed D1 (repo harness) with the real better-auth
 * instance; session rows and authenticated reads are both asserted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createAuth } from '../../auth/auth'

const BASE = 'http://localhost:5173'
const SECRET = 'change-password-revocation-test-secret-32ch'
const EMAIL = 'owner@example.com'
const OLD_PASSWORD = 'OldPassword123!'
const NEW_PASSWORD = 'NewPassword456!'

type TestAuth = ReturnType<typeof createAuth>

function createCookieJar() {
  const jar = new Map<string, string>()
  return {
    absorb(response: Response) {
      for (const raw of response.headers.getSetCookie()) {
        const pair = raw.split(';')[0] ?? ''
        const eq = pair.indexOf('=')
        if (eq === -1) continue
        jar.set(pair.slice(0, eq), pair.slice(eq + 1))
      }
    },
    header() {
      return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
    },
    clear() {
      jar.clear()
    },
  }
}

async function call(
  auth: TestAuth,
  path: string,
  init: { method?: string; body?: unknown; cookie?: string } = {}
) {
  const headers = new Headers({ origin: BASE })
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  if (init.cookie) headers.set('cookie', init.cookie)
  const response = await auth.handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  )
  return { response, body: await response.json().catch(() => null) }
}

async function sessionCount(harness: RealD1Harness, email: string): Promise<number> {
  const result = await harness.execute(
    'SELECT COUNT(*) AS count FROM session WHERE userId = (SELECT id FROM user WHERE email = ?1)',
    [email]
  )
  return Number(result.rows[0]?.[0] ?? 0)
}

describe('/change-password revokes other sessions server-side', () => {
  let harness: RealD1Harness
  let auth: TestAuth
  let victimCookie: ReturnType<typeof createCookieJar>
  let hijackerCookie: ReturnType<typeof createCookieJar>

  beforeAll(async () => {
    harness = await createRealD1()
    auth = createAuth(harness.db, { secret: SECRET, baseURL: BASE, allowDevOrigins: true })

    victimCookie = createCookieJar()
    hijackerCookie = createCookieJar()

    const signUp = await call(auth, '/sign-up/email', {
      method: 'POST',
      body: { email: EMAIL, password: OLD_PASSWORD, name: 'Owner' },
    })
    expect([200, 201]).toContain(signUp.response.status)
    victimCookie.absorb(signUp.response)

    const signIn = await call(auth, '/sign-in/email', {
      method: 'POST',
      body: { email: EMAIL, password: OLD_PASSWORD },
    })
    expect(signIn.response.status).toBe(200)
    hijackerCookie.absorb(signIn.response)
  })

  afterAll(() => {
    harness.close()
  })

  it('starts with two live sessions for the one user', async () => {
    expect(await sessionCount(harness, EMAIL)).toBe(2)
  })

  it('revokes the other session when the caller does not ask for it', async () => {
    const changed = await call(auth, '/change-password', {
      method: 'POST',
      cookie: victimCookie.header(),
      body: { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
    })
    expect(changed.response.status).toBe(200)
    // The caller did not set the body flag: the revocation must be server-side.
    const payload = (changed.body ?? {}) as { body?: { token?: unknown } }
    expect(payload.body?.token ?? null).toBeNull()

    expect(await sessionCount(harness, EMAIL)).toBe(1)

    // DB-backed read: the hijacker's cookie is dead.
    const hijackerSession = await call(auth, '/get-session?disableCookieCache=true', {
      cookie: hijackerCookie.header(),
    })
    expect(hijackerSession.body).toBeNull()

    // The victim's own session survives, and the new password works.
    const victimSession = await call(auth, '/get-session?disableCookieCache=true', {
      cookie: victimCookie.header(),
    })
    const user = (victimSession.body as { user?: { email?: string } } | null)?.user
    expect(user?.email).toBe(EMAIL)

    const relogin = await call(auth, '/sign-in/email', {
      method: 'POST',
      body: { email: EMAIL, password: NEW_PASSWORD },
    })
    expect(relogin.response.status).toBe(200)
  })

  it('still returns a usable session when the caller does pass revokeOtherSessions', async () => {
    const fresh = createCookieJar()
    const signIn = await call(auth, '/sign-in/email', {
      method: 'POST',
      body: { email: EMAIL, password: NEW_PASSWORD },
    })
    fresh.absorb(signIn.response)
    const other = createCookieJar()
    const otherSignIn = await call(auth, '/sign-in/email', {
      method: 'POST',
      body: { email: EMAIL, password: NEW_PASSWORD },
    })
    other.absorb(otherSignIn.response)
    expect(await sessionCount(harness, EMAIL)).toBeGreaterThan(2)

    const changed = await call(auth, '/change-password', {
      method: 'POST',
      cookie: fresh.header(),
      body: {
        currentPassword: NEW_PASSWORD,
        newPassword: 'EvenNewerPassword789!',
        revokeOtherSessions: true,
      },
    })
    expect(changed.response.status).toBe(200)

    // better-auth deletes every session then mints a replacement for the caller;
    // the after-hook must not revoke that replacement.
    const survivor = createCookieJar()
    survivor.absorb(changed.response)
    const session = await call(auth, '/get-session?disableCookieCache=true', {
      cookie: survivor.header(),
    })
    const user = (session.body as { user?: { email?: string } } | null)?.user
    expect(user?.email).toBe(EMAIL)

    const hijackerSession = await call(auth, '/get-session?disableCookieCache=true', {
      cookie: other.header(),
    })
    expect(hijackerSession.body).toBeNull()

    // The flag path leaves exactly the replacement session behind.
    expect(await sessionCount(harness, EMAIL)).toBe(1)
  })

  it('leaves unrelated paths and other endpoints untouched', async () => {
    const before = await sessionCount(harness, EMAIL)
    const jar = createCookieJar()
    const signIn = await call(auth, '/sign-in/email', {
      method: 'POST',
      body: { email: EMAIL, password: 'EvenNewerPassword789!' },
    })
    expect(signIn.response.status).toBe(200)
    jar.absorb(signIn.response)

    // A sign-in creates exactly one session: the hook must not fire on it.
    expect(await sessionCount(harness, EMAIL)).toBe(before + 1)

    // A plain session read revokes nothing.
    await call(auth, '/get-session', { cookie: jar.header() })
    expect(await sessionCount(harness, EMAIL)).toBe(before + 1)
  })
})
