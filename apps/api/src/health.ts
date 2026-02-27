import { env } from 'cloudflare:workers'
import type { Env } from '@/env'

export type SubsystemStatus = 'ok' | 'missing'

export interface HealthStatus {
  status: 'ok' | 'degraded'
  timestamp: string
  version: string
  subsystems: {
    database: SubsystemStatus
    cache: SubsystemStatus
    media: SubsystemStatus
    assets: SubsystemStatus
    scheduler: SubsystemStatus
    webhooks: SubsystemStatus
  }
}

function bindingStatus(binding: unknown): SubsystemStatus {
  return binding ? 'ok' : 'missing'
}

export function buildHealthStatus(): HealthStatus {
  const typedEnv = env as unknown as Env
  const subsystems: HealthStatus['subsystems'] = {
    database: bindingStatus(typedEnv.DB),
    cache: bindingStatus(typedEnv.CACHE),
    media: bindingStatus(typedEnv.MEDIA),
    assets: bindingStatus(typedEnv.ASSETS),
    scheduler: bindingStatus(typedEnv.PUBLISH_SCHEDULER),
    webhooks: bindingStatus(typedEnv.WEBHOOK_QUEUE),
  }

  const hasMissingSubsystem = Object.values(subsystems).includes('missing')

  return {
    status: hasMissingSubsystem ? 'degraded' : 'ok',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    subsystems,
  }
}
