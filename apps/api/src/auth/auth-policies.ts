import { isDevEnvironment, type Env } from '@/env'
import { logger } from '@/observability/logger'
import { parseBooleanEnv } from '@/shared/utils/env-flags'


export type SignupPolicy = 'open' | 'invite-only' | 'disabled'

// fallow-ignore-next-line unused-export
export const SIGNUP_POLICIES: readonly SignupPolicy[] = ['open', 'invite-only', 'disabled']

export type AuthEmailMessage = {
  to: string
  subject: string
  text: string
  html?: string
}

export interface AuthEmailSender {
  send(message: AuthEmailMessage): Promise<void>
}

export type AuthPolicies = {
  signupPolicy: SignupPolicy
  emailSender?: AuthEmailSender
  requireMfaForSuperAdmins: boolean
}

export type AuthPolicyOverrides = Partial<AuthPolicies>

export function createConsoleEmailSender(
  write: (line: string, data: Record<string, unknown>) => void = (line, data) =>
    logger.info(line, data)
): AuthEmailSender {
  return {
    async send(message) {
      // Never log the body: verification/reset messages carry credential
      // URLs (tokens) — anyone with log access could redeem them. Event +
      // recipient + subject only (MAIN parity, R11 P2-23).
      write('auth_email_console_sender', {
        to: message.to,
        subject: message.subject,
      })
    },
  }
}

// fallow-ignore-next-line unused-export
export function isSignupPolicy(value: unknown): value is SignupPolicy {
  return typeof value === 'string' && (SIGNUP_POLICIES as readonly string[]).includes(value)
}

export function parseSignupPolicy(
  raw: string | undefined,
  environment?: string
): SignupPolicy {
  // Safe hosted default (SAAS/MAIN parity): without an explicit
  // SIGNUP_POLICY, non-dev deployments are invite-only (first user still
  // bootstraps); dev keeps frictionless open signup.
  if (raw === undefined || raw.trim() === '') {
    return isDevEnvironment({ ENVIRONMENT: environment }) ? 'open' : 'invite-only'
  }
  const normalized = raw.trim().toLowerCase()
  return isSignupPolicy(normalized) ? normalized : 'disabled'
}

export function validateAuthPolicyEnv(env: Partial<Env>): void {
  const rawPolicy = env.SIGNUP_POLICY
  if (rawPolicy !== undefined && rawPolicy.trim() !== '') {
    if (!isSignupPolicy(rawPolicy.trim().toLowerCase())) {
      throw new Error(`SIGNUP_POLICY must be one of: ${SIGNUP_POLICIES.join(', ')}`)
    }
  }
  const rawSender = env.AUTH_EMAIL_SENDER
  if (rawSender !== undefined && rawSender.trim() !== '' && rawSender.trim() !== 'console') {
    throw new Error('AUTH_EMAIL_SENDER only supports "console"; inject other senders in code')
  }
  if (rawSender?.trim() === 'console' && !isDevEnvironment(env)) {
    // The console sender cannot deliver real mail: outside dev it silently
    // drops verification/reset messages while logging would leak tokens
    // (MAIN parity, R11 P2-23).
    throw new Error(
      'AUTH_EMAIL_SENDER=console is only allowed in development environments; configure a real sender in code'
    )
  }
}

let configuredOverrides: AuthPolicyOverrides = {}

export function configureAuthPolicies(overrides: AuthPolicyOverrides): void {
  if (overrides.signupPolicy !== undefined && !isSignupPolicy(overrides.signupPolicy)) {
    throw new Error(`signupPolicy must be one of: ${SIGNUP_POLICIES.join(', ')}`)
  }
  configuredOverrides = { ...overrides }
}

export function __resetAuthPoliciesForTests(): void {
  configuredOverrides = {}
}

let consoleSender: AuthEmailSender | undefined

export function resolveAuthPolicies(env: Partial<Env>): AuthPolicies {
  const envSender =
    env.AUTH_EMAIL_SENDER?.trim() === 'console'
      ? (consoleSender ??= createConsoleEmailSender())
      : undefined
  return {
    signupPolicy: configuredOverrides.signupPolicy ?? parseSignupPolicy(env.SIGNUP_POLICY, env.ENVIRONMENT),
    emailSender: configuredOverrides.emailSender ?? envSender,
    requireMfaForSuperAdmins:
      configuredOverrides.requireMfaForSuperAdmins ??
      parseBooleanEnv(env.SUPER_ADMIN_REQUIRE_MFA),
  }
}
