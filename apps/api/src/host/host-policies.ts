import type { AuthPolicyOverrides } from '@/auth/auth-policies'
import type { RateLimitCategory, RateLimitPolicy } from '@/auth/rate-limit.middleware'
import { logger } from '@/observability/logger'
import type { LimitDimension, TenantLimits } from './limits'
import type { UsageSink } from './usage'


export type TenantCreationSource =
  | 'admin-api'
  | 'onboarding'

export interface TenantCreationActor {
  userId: string
  email: string
  isSuperAdmin: boolean
  source: TenantCreationSource
}

export type InitialTenantStatus = 'active' | 'pending'

export type TenantCreationDecision =
  | boolean
  | { allowed: true; initialStatus?: InitialTenantStatus }
  | { allowed: false; reason?: string }

export type TenantEventType =
  | 'tenant.created'
  | 'tenant.activated'
  | 'tenant.suspended'
  | 'tenant.deleted'
  | 'tenant.limit_reached'

export interface TenantLimitReached {
  dimension: LimitDimension
  kind: 'quota' | 'rate'
  limit?: number
  used?: number
  upgradeUrl?: string
  period: string
}

export interface TenantLifecycleEvent {
  id: string
  event: TenantEventType
  timestamp: string
  tenant: { id: string; slug: string; name: string; status: string }
  previousStatus?: string
  actorId?: string
  limit?: TenantLimitReached
}

export interface TenantRateLimitRequest {
  tenantSlug: string
  category: RateLimitCategory
  defaultPolicy: RateLimitPolicy
}

export interface TenantRateLimitPolicy extends RateLimitPolicy {
  tenantLimit?: number
  upgradeUrl?: string
}

export interface HostPolicies {
  canCreateTenant?: (
    actor: TenantCreationActor
  ) => TenantCreationDecision | Promise<TenantCreationDecision>
  onTenantEvent?: (event: TenantLifecycleEvent) => void | Promise<void>
  auth?: AuthPolicyOverrides
  usageSink?: UsageSink
  limits?: TenantLimits
  rateLimits?: (
    request: TenantRateLimitRequest
  ) => TenantRateLimitPolicy | undefined | Promise<TenantRateLimitPolicy | undefined>
}

export interface ResolvedHostPolicies {
  canCreateTenant: (actor: TenantCreationActor) => Promise<NormalizedTenantCreationDecision>
  onTenantEvent?: HostPolicies['onTenantEvent']
  usageSink?: UsageSink
  limits?: TenantLimits
  rateLimits?: HostPolicies['rateLimits']
}

export type NormalizedTenantCreationDecision =
  | { allowed: true; initialStatus: InitialTenantStatus }
  | { allowed: false; reason?: string }

export function defaultCanCreateTenant(actor: TenantCreationActor): boolean {
  return actor.source === 'onboarding' || actor.isSuperAdmin
}

function normalizeDecision(decision: TenantCreationDecision): NormalizedTenantCreationDecision {
  if (decision === true) return { allowed: true, initialStatus: 'active' }
  if (decision === false || !decision || typeof decision !== 'object') return { allowed: false }
  if (decision.allowed === true) {
    return {
      allowed: true,
      initialStatus: decision.initialStatus === 'pending' ? 'pending' : 'active',
    }
  }
  return { allowed: false, reason: decision.reason }
}

export function resolveHostPolicies(host: HostPolicies = {}): ResolvedHostPolicies {
  const canCreate = host.canCreateTenant ?? defaultCanCreateTenant
  return {
    canCreateTenant: async (actor) => {
      try {
        return normalizeDecision(await canCreate(actor))
      } catch (err) {
        logger.error('host_can_create_tenant_failed', {
          error: err instanceof Error ? err.message : String(err),
        })
        return { allowed: false }
      }
    },
    onTenantEvent: host.onTenantEvent,
    usageSink: host.usageSink,
    limits: host.limits,
    rateLimits: host.rateLimits,
  }
}
