import type { HostRuntime } from './host-context'
import { type LimitExceeded, type LimitTenant, toLimitTenant } from './limits'

export type AiHostHooks = {
  checkQuota: () => Promise<LimitExceeded | null>
  onUsage: (usage: { tier: string; inputTokens: number; outputTokens: number }) => void
}

export function createAiHostHooks(
  runtime: HostRuntime,
  options: { source: unknown; tenant: LimitTenant | undefined; actorId?: string }
): AiHostHooks | undefined {
  if (!options.tenant) return undefined
  const tenant = toLimitTenant(options.tenant)
  return {
    checkQuota: () =>
      runtime.limits.check(options.source, {
        dimension: 'ai_tokens',
        amount: 0,
        tenant,
        ...(options.actorId && { actor: { userId: options.actorId } }),
      }),
    onUsage: (usage) =>
      runtime.usage.record(options.source, {
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        metric: 'ai_tokens',
        quantity: Math.max(0, usage.inputTokens) + Math.max(0, usage.outputTokens),
        detail: usage.tier,
      }),
  }
}
