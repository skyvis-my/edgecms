import { describe, expect, it } from 'bun:test'
import {
  hasSuperAdminAllowlistConfigured,
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'

describe('super-admin helpers', () => {
  it('parses configured emails with trimming and normalization', () => {
    expect(
      parseSuperAdminEmails(' Admin@Example.com, owner@example.com , ,ADMIN@example.com ')
    ).toEqual(['admin@example.com', 'owner@example.com'])
  })

  // CORRECTED (r6-e-f-superadmin-email). This file used to assert
  //   isSuperAdminEmail('ADMIN@example.com', configured) === true
  // i.e. it pinned the privilege escalation itself: an allowlisted address with
  // no verification evidence unlocked `manage:all`. A bare email carries no
  // proof of mailbox control, so it now grants nothing.
  it('matches a verified super-admin email case-insensitively', () => {
    const configured = parseSuperAdminEmails('admin@example.com,owner@example.com')
    expect(isSuperAdminEmail({ email: 'ADMIN@example.com', emailVerified: true }, configured)).toBe(
      true
    )
    expect(isSuperAdminEmail({ email: ' Owner@Example.com ', emailVerified: true }, configured)).toBe(
      true
    )
    expect(isSuperAdminEmail({ email: 'user@example.com', emailVerified: true }, configured)).toBe(
      false
    )
  })

  it('refuses an allowlisted email that is not verified', () => {
    const configured = parseSuperAdminEmails('admin@example.com')
    expect(isSuperAdminEmail({ email: 'admin@example.com', emailVerified: false }, configured)).toBe(
      false
    )
  })

  it('fails closed when verification evidence is missing or malformed', () => {
    const configured = parseSuperAdminEmails('admin@example.com')
    // Absent key / undefined / null / non-boolean are all "not proven". None of
    // these may default to true — that default would undo the whole fix.
    expect(isSuperAdminEmail({ email: 'admin@example.com', emailVerified: undefined }, configured))
      .toBe(false)
    expect(isSuperAdminEmail({ email: 'admin@example.com', emailVerified: null }, configured)).toBe(
      false
    )
    expect(isSuperAdminEmail({ email: 'admin@example.com', emailVerified: 1 }, configured)).toBe(false)
    expect(
      isSuperAdminEmail({ email: 'admin@example.com', emailVerified: 'true' }, configured)
    ).toBe(false)
    // The `emailVerified` KEY is required by the signature, so a call site that
    // forgets it does not compile; writing it out as undefined is the inert case.
    expect(
      isSuperAdminEmail({ email: 'admin@example.com', emailVerified: undefined }, configured)
    ).toBe(false)
    expect(isSuperAdminEmail({ email: 'admin@example.com', emailVerified: true }, [])).toBe(false)
    expect(isSuperAdminEmail(undefined, configured)).toBe(false)
    expect(isSuperAdminEmail(null, configured)).toBe(false)
  })

  it('never grants on a bare email string (legacy signature is inert)', () => {
    const configured = parseSuperAdminEmails('admin@example.com')
    expect(isSuperAdminEmail('ADMIN@example.com', configured)).toBe(false)
    expect(isSuperAdminEmail(null, configured)).toBe(false)
  })

  it('rejects a non-string or empty address even when verified', () => {
    const configured = parseSuperAdminEmails('admin@example.com')
    expect(isSuperAdminEmail({ email: undefined, emailVerified: true }, configured)).toBe(false)
    expect(isSuperAdminEmail({ email: '', emailVerified: true }, configured)).toBe(false)
    expect(isSuperAdminEmail({ email: 42, emailVerified: true }, configured)).toBe(false)
  })

  it('keeps "allowlist not configured" distinct from "you are not the admin"', () => {
    expect(hasSuperAdminAllowlistConfigured(parseSuperAdminEmails(undefined))).toBe(false)
    expect(hasSuperAdminAllowlistConfigured(parseSuperAdminEmails(' , '))).toBe(false)
    expect(hasSuperAdminAllowlistConfigured(parseSuperAdminEmails('admin@example.com'))).toBe(true)
  })

  it('pairs email and verification when adapting an unknown session shape', () => {
    const configured = parseSuperAdminEmails('admin@example.com')
    expect(
      isSuperAdminEmail(superAdminEmailSubject({ email: 'ADMIN@example.com', emailVerified: true }), configured)
    ).toBe(true)
    // A caller that cannot see emailVerified gets a denial, not a guess.
    expect(isSuperAdminEmail(superAdminEmailSubject({ email: 'admin@example.com' }), configured)).toBe(
      false
    )
    expect(isSuperAdminEmail(superAdminEmailSubject(undefined), configured)).toBe(false)
  })

  it('accepts super-admin role variants', () => {
    expect(hasSuperAdminRole('super-admin')).toBe(true)
    expect(hasSuperAdminRole('super_admin')).toBe(true)
    expect(hasSuperAdminRole('super admin')).toBe(true)
    expect(hasSuperAdminRole('admin')).toBe(false)
  })
})
