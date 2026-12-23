import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { aiAccessRepository } from './ai-settings.repository'

export const AI_CONTENT_PROVIDERS = [
  {
    id: 'qwen',
    name: 'Qwen',
    operator: 'Alibaba Cloud',
    route: 'Cloudflare AI Gateway',
    purpose: 'Primary model for AI commands, workflows and import analysis',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    operator: 'Google',
    route: 'Cloudflare AI Gateway',
    purpose: 'Fallback model when Qwen is unavailable',
  },
  {
    id: 'workers-ai',
    name: 'Workers AI embeddings',
    operator: 'Cloudflare',
    route: 'Workers AI binding',
    purpose: 'Embeddings for semantic search (published entries, asset file names)',
  },
] as const

export const AI_DISABLED_CODE = 'AI_DISABLED'
export const AI_DISABLED_MESSAGE =
  'AI features are turned off for this tenant. A tenant owner or admin can enable them in Settings → AI.'

export async function isTenantAiEnabled(input: {
  db?: Database
  workerEnv?: Partial<Pick<Env, 'DB'>>
  tenantId?: string | null
}): Promise<boolean> {
  const { tenantId } = input
  if (!tenantId || tenantId === 'global') return true
  const db = input.workerEnv?.DB ? createDb(input.workerEnv.DB) : input.db
  if (!db) return false
  try {
    return (await aiAccessRepository.findAiEnabled(db, tenantId)) === true
  } catch {
    // R10 P2-42: resolution failures fail CLOSED. The old missing-column
    // fallback returned true (pre-migration DBs silently ran AI for
    // tenants that had disabled it).
    return false
  }
}
