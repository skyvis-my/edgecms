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

/**
 * The trust evidence a `SUPER_ADMIN_EMAILS` grant requires.
 *
 * `emailVerified` is deliberately a REQUIRED member (its type includes
 * `undefined`, but the key itself must be written at the call site) so that no
 * caller can construct a grant without deciding, in code, where its
 * verification evidence came from. A bare `email` string is not accepted
 * anywhere in this shape — that is what makes the check un-forgettable: the
 * previous signature `isSuperAdminEmail(email: string, configured)` let a call
 * site hand over an address and silently have nothing left to verify.
 */
export type SuperAdminEmailSubject = {
  // `unknown` on purpose: session/user shapes reach here through casts from
  // several controllers, and the predicate validates both fields at runtime
  // (`typeof email === 'string'`, `emailVerified === true`). Widening the input
  // type cannot widen the grant.
  email?: unknown
  emailVerified: unknown
}

/**
 * The ONLY supported email-based super-admin grant.
 *
 * Both conditions must hold:
 *  1. the address is in the operator-configured allowlist, AND
 *  2. the account carries positive verification evidence (`emailVerified === true`).
 *
 * Condition 2 is the whole point. `SUPER_ADMIN_EMAILS` grants `manage:all`
 * globally (see authorization.ts:160), i.e. it is scoped to nobody, so it must
 * be anchored to something the registrant had to prove. Without it, on a fresh
 * deployment whoever signs up the owner's address first owns every tenant — and
 * mailbox control was never demonstrated, because `user.emailVerified` exists in
 * the D1 schema (auth.schema.ts, default false) and nothing used to read it.
 *
 * Fail-closed by construction: an absent, null, non-boolean, or false
 * `emailVerified` yields `false`. Do not "fix" this with `?? true`.
 *
 * Note the grant is email-scoped only. `hasSuperAdminRole` below and the
 * `sa` access-token claim are separate paths and are NOT affected by this
 * function.
 */
export function isSuperAdminEmail(
  subject: SuperAdminEmailSubject | null | undefined,
  configured: string[],
): boolean
/**
 * DEPRECATED TOMBSTONE — grants nothing.
 *
 * Exists only so call sites this lane may not edit (notably
 * `commands/commands.controller.ts`, owned by a sibling lane) keep compiling.
 * A bare email string carries no verification evidence, so it can never grant:
 * this overload is hard-wired to `false` rather than re-deriving the rule, so
 * the old signature cannot become a bypass again. Those sites must migrate to
 * the object form above, passing the actor's `emailVerified`.
 *
 * @deprecated Pass a {@link SuperAdminEmailSubject} so the verification check is
 * part of the call. This overload always returns false.
 */
export function isSuperAdminEmail(
  email: string | null | undefined,
  configured: string[],
): false
export function isSuperAdminEmail(
  subject: SuperAdminEmailSubject | string | null | undefined,
  configured: string[],
): boolean {
  if (configured.length === 0) return false

  // Legacy string form: no verification evidence can exist, so grant nothing.
  if (typeof subject === 'string' || subject == null) return false

  const email = subject.email
  if (typeof email !== 'string' || email.length === 0) return false
  if (subject.emailVerified !== true) return false

  return configured.includes(normalizeEmail(email))
}

/**
 * Adapt a session/claim user object of unknown shape into a grant subject.
 *
 * This exists so a call site cannot hand over the address without also handing
 * over the verification verdict: the two fields are read from the same object,
 * in the same expression. It does not infer verification — a user object that
 * lacks `emailVerified` produces `{ emailVerified: undefined }`, which grants
 * nothing.
 */
export function superAdminEmailSubject(user: unknown): SuperAdminEmailSubject {
  const candidate = user as { email?: unknown; emailVerified?: unknown } | null | undefined
  return { email: candidate?.email, emailVerified: candidate?.emailVerified }
}

/**
 * True when the operator actually configured an allowlist.
 *
 * Distinct from "this caller is not the admin": several super-admin mounts
 * deliberately answer with a CONFIG-style 403 ("Set SUPER_ADMIN_EMAILS") when
 * nothing is configured, instead of pretending the caller is merely
 * unprivileged. Keep using this helper for that branch so the two failure
 * modes do not collapse into one.
 */
export function hasSuperAdminAllowlistConfigured(configured: string[]): boolean {
  return configured.length > 0
}

export function hasSuperAdminRole(role: unknown): boolean {
  if (typeof role !== 'string') return false
  const normalizedRole = role
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '')
  return normalizedRole === 'superadmin'
}
