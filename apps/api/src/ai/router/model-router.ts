import type { LanguageModel } from 'ai'
import type { CommandType } from '@/shared/schemas'
import { getModel, type ModelTier } from '../providers/registry'


export interface ModelRouterEnv {
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
}

// fallow-ignore-next-line unused-export
export const COMMAND_TIER_MAP: Record<CommandType, ModelTier> = {
  createEntry: 'nano',
  updateEntry: 'nano',
  deleteEntry: 'nano',
  publishNow: 'nano',
  unpublishNow: 'nano',

  bulkUpdate: 'mid',
  linkRelation: 'mid',
  unlinkRelation: 'mid',
  updateSingleton: 'mid',
  schedulePublish: 'mid',
  scheduleUnpublish: 'mid',
  cancelSchedule: 'mid',

  transaction: 'heavy',
}

// fallow-ignore-next-line unused-export
export function getModelForCommand(commandType: CommandType, env: ModelRouterEnv): LanguageModel {
  const tier = COMMAND_TIER_MAP[commandType] ?? 'heavy'
  return getModel(tier, env)
}

// fallow-ignore-next-line unused-export
export function getTierForCommand(commandType: CommandType): ModelTier {
  return COMMAND_TIER_MAP[commandType] ?? 'heavy'
}

export function inferTierForPrompt(prompt: string): ModelTier {
  const text = prompt.toLowerCase()

  if (text.includes('transaction') || text.includes('across collections')) {
    return 'heavy'
  }

  if (
    text.includes('bulk') ||
    text.includes('relation') ||
    text.includes('schedule') ||
    text.includes('publish at') ||
    text.includes('unpublish at')
  ) {
    return 'mid'
  }

  return 'nano'
}
