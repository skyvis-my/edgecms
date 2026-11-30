/**
 * Wave C / round-5 lane e1 H1 — the `role` column must not be client-writable.
 *
 * `hasSuperAdminRole` (auth/super-admin.ts) matches the raw column string after
 * stripping spaces, underscores and hyphens, so `"superadmin"` in the `user.role`
 * column IS super-admin privilege. Before this guard, `user.additionalFields.role`
 * declared only `{ type, defaultValue }`, and better-auth writes any supplied value
 * for a field that does not set `input: false` — so an anonymous
 * `POST /api/auth/sign-up/email` with `{"role":"superadmin"}` minted a global admin.
 *
 * Enforcement side (verified against the pinned dependency, not assumed):
 * better-auth@1.7.7 dist/db/schema.mjs `parseInputData` — a field with
 * `input === false` + `defaultValue` forces the default on create, and throws
 * FIELD_NOT_ALLOWED when a truthy value is supplied on update.
 */
import { describe, expect, it, mock } from 'bun:test'
import { hasSuperAdminRole } from '../../auth/super-admin'

const betterAuthMock = mock(() => ({
  handler: mock(() => new Response('ok')),
  api: { getSession: mock(async () => null) },
}))
mock.module('better-auth', () => ({ betterAuth: betterAuthMock }))
mock.module('better-auth/adapters/drizzle', () => ({ drizzleAdapter: mock(() => ({ adapter: true })) }))
mock.module('drizzle-orm/d1', () => ({ drizzle: mock(() => ({ db: true })) }))

const { createAuth } = await import(`../../auth/auth?role-input-guard=${Date.now()}`)

function roleFieldConfig() {
  betterAuthMock.mockClear()
  createAuth({} as D1Database, {
    baseURL: 'https://cms.example.com',
    secret: 'test-secret-at-least-32-characters',
  })
  const call = betterAuthMock.mock.calls[0] as
    | [{ user?: { additionalFields?: Record<string, Record<string, unknown>> } }]
    | undefined
  if (!call) throw new Error('expected betterAuth to have been called')
  return call[0].user?.additionalFields?.role
}

describe('user.role is not settable through better-auth self-service', () => {
  it('declares the role field as non-input with a viewer default', () => {
    expect(roleFieldConfig()).toMatchObject({ input: false, defaultValue: 'viewer' })
  })

  it('keeps the coupling that makes the guard load-bearing', () => {
    // If this ever becomes false, the guard above is dead config, not a control —
    // in which case delete the comment, not the flag.
    expect(hasSuperAdminRole('superadmin')).toBe(true)
    expect(hasSuperAdminRole('Super_Admin')).toBe(true)
  })
})
