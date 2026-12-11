import { isDevEnvironment } from '@/env'

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

const parsedSuperAdminEmailsCache = new Map<string, string[]>()

export function parseSuperAdminEmails(raw: string | undefined): string[] {
  if (!raw) return []
  // Called on authorized requests with the same env string; memoize by raw
  // value (bounded: env strings are few and startup-fixed in practice).
  // Callers only read the result (membership checks).
  const cached = parsedSuperAdminEmailsCache.get(raw)
  if (cached) return cached
  const parsed = [...new Set(raw.split(',').map(normalizeEmail).filter(Boolean))]
  if (parsedSuperAdminEmailsCache.size >= 16) {
    const oldest = parsedSuperAdminEmailsCache.keys().next().value
    if (oldest !== undefined) parsedSuperAdminEmailsCache.delete(oldest)
  }
  parsedSuperAdminEmailsCache.set(raw, parsed)
  return parsed
}

export function isListedSuperAdminEmail(
  email: string | null | undefined,
  configured: string[]
): boolean {
  if (!email) return false
  return configured.includes(normalizeEmail(email))
}

export function isSuperAdminEmail(
  email: string | null | undefined,
  configured: string[],
  emailVerified: boolean | null | undefined
): boolean {
  return emailVerified === true && isListedSuperAdminEmail(email, configured)
}

export function hasSuperAdminRole(role: unknown): boolean {
  if (typeof role !== 'string') return false
  const normalizedRole = role
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '')
  return normalizedRole === 'superadmin'
}

export function isSuperAdminUser(
  user: { email?: string | null; emailVerified?: boolean | null; role?: unknown } | undefined,
  config: { SUPER_ADMIN_EMAILS?: string; SUPER_ADMIN_DEV_MODE?: string; ENVIRONMENT?: string }
): boolean {
  if (!user) return false
  if (hasSuperAdminRole(user.role)) return true
  const emails = parseSuperAdminEmails(config.SUPER_ADMIN_EMAILS)
  // Dev-mode grant is conjunctive (mirrors the main repo): it fires only
  // in a recognised dev environment, never on an unmarked worker.
  if (emails.length === 0) {
    return config.SUPER_ADMIN_DEV_MODE === 'true' && isDevEnvironment(config)
  }
  return isSuperAdminEmail(user.email, emails, user.emailVerified)
}
