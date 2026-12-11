import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  __resetAuthPoliciesForTests,
  configureAuthPolicies,
  createConsoleEmailSender,
  parseSignupPolicy,
  resolveAuthPolicies,
  validateAuthPolicyEnv,
} from '@/auth/auth-policies'
import { enforceSignupPolicy, enforceSuperAdminEmailSignup } from '@/auth/signup-policy'

const mockCountAll = vi.fn()
const mockHasAnyUser = vi.fn()
vi.mock('@/users/users.repository', () => ({
  usersRepository: {
    countAll: (...args: unknown[]) => mockCountAll(...args),
    hasAnyUser: (...args: unknown[]) => mockHasAnyUser(...args),
  },
}))

afterEach(() => {
  __resetAuthPoliciesForTests()
})

beforeEach(() => {
  vi.clearAllMocks()
  mockCountAll.mockResolvedValue(3)
  mockHasAnyUser.mockResolvedValue(true)
})

describe('parseSignupPolicy (MAIN port of SaaS policy)', () => {
  it('defaults to invite-only outside dev, open in dev', () => {
    expect(parseSignupPolicy(undefined)).toBe('invite-only')
    expect(parseSignupPolicy('  ')).toBe('invite-only')
    expect(parseSignupPolicy(undefined, 'production')).toBe('invite-only')
    expect(parseSignupPolicy(undefined, 'development')).toBe('open')
    expect(parseSignupPolicy(undefined, 'local')).toBe('open')
  })

  it('accepts the three policies case-insensitively and fails closed', () => {
    expect(parseSignupPolicy('open')).toBe('open')
    expect(parseSignupPolicy('Invite-Only')).toBe('invite-only')
    expect(parseSignupPolicy('DISABLED')).toBe('disabled')
    expect(parseSignupPolicy('closed')).toBe('disabled')
  })
})

describe('validateAuthPolicyEnv', () => {
  it('rejects unknown signup policies and senders at bootstrap', () => {
    expect(() => validateAuthPolicyEnv({ SIGNUP_POLICY: 'closed' })).toThrow('SIGNUP_POLICY')
    expect(() => validateAuthPolicyEnv({ AUTH_EMAIL_SENDER: 'smtp' })).toThrow('AUTH_EMAIL_SENDER')
  })

  it('accepts valid values', () => {
    expect(() =>
      validateAuthPolicyEnv({ SIGNUP_POLICY: 'invite-only', AUTH_EMAIL_SENDER: 'console', ENVIRONMENT: 'development' })
    ).not.toThrow()
    expect(() => validateAuthPolicyEnv({ SIGNUP_POLICY: 'invite-only' })).not.toThrow()
  })

  it('refuses the console sender outside development (W5-01 P2)', () => {
    expect(() => validateAuthPolicyEnv({ AUTH_EMAIL_SENDER: 'console' })).toThrow('console')
    expect(() =>
      validateAuthPolicyEnv({ AUTH_EMAIL_SENDER: 'console', ENVIRONMENT: 'production' })
    ).toThrow('console')
  })
})

describe('resolveAuthPolicies', () => {
  it('reads env vars', () => {
    const policies = resolveAuthPolicies({
      SIGNUP_POLICY: 'disabled',
      AUTH_EMAIL_SENDER: 'console',
    })
    expect(policies.signupPolicy).toBe('disabled')
    expect(policies.emailSender).toBeDefined()
  })

  it('defaults to invite-only with no configuration outside dev environments', () => {
    expect(resolveAuthPolicies({}).signupPolicy).toBe('invite-only')
    expect(resolveAuthPolicies({ ENVIRONMENT: 'development' }).signupPolicy).toBe('open')
  })

  it('lets composition-time overrides win over env', () => {
    const sender = { send: async () => {} }
    configureAuthPolicies({ signupPolicy: 'invite-only', emailSender: sender })
    const policies = resolveAuthPolicies({ SIGNUP_POLICY: 'open' })
    expect(policies.signupPolicy).toBe('invite-only')
    expect(policies.emailSender).toBe(sender)
  })

  it('rejects invalid overrides', () => {
    expect(() => configureAuthPolicies({ signupPolicy: 'nope' as never })).toThrow()
  })
})

describe('createConsoleEmailSender', () => {
  it('writes the message instead of sending it', async () => {
    const lines: Record<string, unknown>[] = []
    await createConsoleEmailSender((_line, data) => lines.push(data)).send({
      to: 'a@example.com',
      subject: 'Hi',
      text: 'link',
    })
    // Body is never logged: it carries verification/reset credential URLs.
    expect(lines).toEqual([{ to: 'a@example.com', subject: 'Hi' }])
  })
})

describe('enforceSignupPolicy', () => {
  const db = {} as never

  it('allows open policy without touching the user table', async () => {
    await expect(
      enforceSignupPolicy(db, { policy: 'open', email: 'a@example.com' })
    ).resolves.toBeUndefined()
    expect(mockHasAnyUser).not.toHaveBeenCalled()
  })

  it('allows the first user (bootstrap) under every policy', async () => {
    mockHasAnyUser.mockResolvedValue(false)
    await expect(
      enforceSignupPolicy(db, { policy: 'disabled', email: 'a@example.com' })
    ).resolves.toBeUndefined()
    await expect(
      enforceSignupPolicy(db, { policy: 'invite-only', email: 'a@example.com' })
    ).resolves.toBeUndefined()
  })

  it('rejects disabled policy once users exist', async () => {
    await expect(
      enforceSignupPolicy(db, { policy: 'disabled', email: 'a@example.com' })
    ).rejects.toThrow('Sign-up is disabled')
  })

  it('fails closed on invite-only (MAIN has no invite store yet)', async () => {
    await expect(
      enforceSignupPolicy(db, { policy: 'invite-only', email: 'a@example.com' })
    ).rejects.toThrow('Sign-up requires an invite')
  })
})

describe('enforceSuperAdminEmailSignup', () => {
  it('rejects unverified signup for a listed super-admin address', () => {
    expect(() =>
      enforceSuperAdminEmailSignup({
        email: 'root@example.com',
        superAdminEmails: ['root@example.com'],
        emailVerified: false,
        verificationEnforced: false,
      })
    ).toThrow('reserved for a super-admin')
  })

  it('allows when verification is enforced or email verified or not listed', () => {
    expect(() =>
      enforceSuperAdminEmailSignup({
        email: 'root@example.com',
        superAdminEmails: ['root@example.com'],
        emailVerified: false,
        verificationEnforced: true,
      })
    ).not.toThrow()
    expect(() =>
      enforceSuperAdminEmailSignup({
        email: 'root@example.com',
        superAdminEmails: ['root@example.com'],
        emailVerified: true,
        verificationEnforced: false,
      })
    ).not.toThrow()
    expect(() =>
      enforceSuperAdminEmailSignup({
        email: 'other@example.com',
        superAdminEmails: ['root@example.com'],
        emailVerified: false,
        verificationEnforced: false,
      })
    ).not.toThrow()
  })
})
