/**
 * Failure contract for the server-side other-session revocation hook.
 *
 * The happy path is covered against real D1 in
 * `change-password-revokes-other-sessions.test.ts`. This file pins the
 * degraded path: when the session adapter is unavailable or fails, the
 * password change must NOT report silent success while a hijacker's
 * session stays live. The hook must surface a visible failure and make a
 * best-effort attempt to end the caller's own session so the victim must
 * re-authenticate with the new password.
 */
import { describe, expect, it } from 'bun:test'
import { revokeOtherSessionsAfterPasswordChange } from '../../auth/auth'

function ctxWith(overrides: {
  listSessions?: (userId: string) => Promise<Array<{ token: string; expiresAt: Date }>>
  deleteSession?: (token: string) => Promise<void>
}) {
  return {
    path: '/api/auth/change-password',
    body: {},
    context: {
      session: {
        user: { id: 'user-1' },
        session: { token: 'current-token' },
      },
      internalAdapter: {
        listSessions: overrides.listSessions,
        deleteSession: overrides.deleteSession,
      },
    },
  }
}

const future = () => new Date(Date.now() + 60_000)

describe('change-password revocation failure contract', () => {
  it('fails visibly when the session adapter is unavailable', async () => {
    const ctx = {
      path: '/api/auth/change-password',
      body: {},
      context: {
        session: { user: { id: 'user-1' }, session: { token: 'current-token' } },
        internalAdapter: {},
      },
    }
    await expect(revokeOtherSessionsAfterPasswordChange(ctx)).rejects.toThrow(
      /revocation/i
    )
  })

  it('ends the caller session and fails visibly when listing sessions throws', async () => {
    const deleted: string[] = []
    const ctx = ctxWith({
      listSessions: async () => {
        throw new Error('d1 unavailable')
      },
      deleteSession: async (token) => {
        deleted.push(token)
      },
    })
    await expect(revokeOtherSessionsAfterPasswordChange(ctx)).rejects.toThrow(
      /revocation/i
    )
    expect(deleted).toEqual(['current-token'])
  })

  it('retries per-session deletes and fails visibly when one delete throws', async () => {
    const deleted: string[] = []
    const ctx = ctxWith({
      listSessions: async () => [
        { token: 'other-token', expiresAt: future() },
        { token: 'current-token', expiresAt: future() },
      ],
      deleteSession: async (token) => {
        deleted.push(token)
        if (token === 'other-token') throw new Error('d1 unavailable')
      },
    })
    await expect(revokeOtherSessionsAfterPasswordChange(ctx)).rejects.toThrow(
      /revocation/i
    )
    // Own session is ended even though the other-session delete failed.
    expect(deleted).toContain('current-token')
  })

  it('still succeeds and preserves the caller session on the happy path', async () => {
    const deleted: string[] = []
    const ctx = ctxWith({
      listSessions: async () => [
        { token: 'other-token', expiresAt: future() },
        { token: 'current-token', expiresAt: future() },
        { token: 'expired-token', expiresAt: new Date(Date.now() - 60_000) },
      ],
      deleteSession: async (token) => {
        deleted.push(token)
      },
    })
    await revokeOtherSessionsAfterPasswordChange(ctx)
    expect(deleted).toEqual(['other-token'])
  })
})
