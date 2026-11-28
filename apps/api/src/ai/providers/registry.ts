import type { LanguageModel } from 'ai'
import { createGatewayProviders, type AIGatewayConfig } from '../gateway/ai-gateway.service'
import { getGemini2Flash, getGemini25Flash } from './gemini'
import { getQwen3_235B, getQwen3Max, getQwenTurbo } from './qwen'
import { logger } from '@/observability/logger'


export type ModelTier = 'nano' | 'mid' | 'heavy'
type ResolvedLanguageModel = Exclude<LanguageModel, string>

function asResolvedLanguageModel(model: LanguageModel): ResolvedLanguageModel {
  if (typeof model === 'string') {
    throw new Error('Expected a provider-backed language model instance')
  }
  return model
}

function createFailoverModel(
  primary: () => ResolvedLanguageModel,
  fallback: (() => ResolvedLanguageModel) | undefined,
  tier: ModelTier
): ResolvedLanguageModel {
  const primaryModel = primary()

  return new Proxy(primaryModel, {
    get(target, prop, receiver) {
      const originalValue = Reflect.get(target as object, prop, receiver)

      if (typeof originalValue !== 'function') {
        return originalValue
      }

// fallow-ignore-next-line complexity
      return async function (...args: unknown[]) {
        try {
          return await (originalValue as (...args: unknown[]) => Promise<unknown>)(...args)
        } catch (primaryError) {
          logger.warn('ai_provider_primary_failed', {
            tier,
            error: primaryError instanceof Error ? primaryError.message : String(primaryError),
            willRetry: true,
          })
          
          try {
            return await (originalValue as (...args: unknown[]) => Promise<unknown>)(...args)
          } catch (retryError) {
            logger.warn('ai_provider_retry_failed', {
              tier,
              error: retryError instanceof Error ? retryError.message : String(retryError),
              hasFallback: !!fallback,
            })
            
            if (fallback) {
              try {
                const fallbackModel = fallback()
                const fallbackMethod = Reflect.get(fallbackModel as object, prop)
                if (typeof fallbackMethod === 'function') {
                  logger.info('ai_provider_failover_triggered', {
                    tier,
                    from: 'primary',
                    to: 'fallback',
                  })
                  return await (fallbackMethod as (...args: unknown[]) => Promise<unknown>)(...args)
                }
              } catch (fallbackError) {
                logger.error('ai_provider_fallback_failed', {
                  tier,
                  error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
                })
                throw primaryError
              }
            }
            
            throw primaryError
          }
        }
      }
    },
  })
}

export interface AIEnv {
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
}

export interface ModelRequestOptions {
  tenantId?: string
  tenantSlug?: string
  requestIntent?: string
  routeClass?: string
}

export function getModel(tier: ModelTier, env: AIEnv, options?: ModelRequestOptions): LanguageModel {
  const qwenKey = env.QWEN_API_KEY
  const geminiKey = env.GEMINI_API_KEY
  const gatewayUrl = env.AI_GATEWAY_URL

  const getPrimaryModel = (): ResolvedLanguageModel => {
    if (gatewayUrl && qwenKey) {
      const gatewayConfig: AIGatewayConfig = {
        routeId: env.AI_GATEWAY_ROUTE_ID,
        guardrailsProfileId: env.AI_GATEWAY_GUARDRAILS_PROFILE_ID,
        requestIntent: options?.requestIntent,
        commandTier: tier,
        routeClass: options?.routeClass,
        tenantId: options?.tenantId,
        tenantSlug: options?.tenantSlug,
      }
      const providers = createGatewayProviders(qwenKey, geminiKey, gatewayUrl, gatewayConfig)
      switch (tier) {
        case 'nano': return asResolvedLanguageModel(providers.qwen.turbo())
        case 'mid': return asResolvedLanguageModel(providers.qwen.mid())
        case 'heavy': return asResolvedLanguageModel(providers.qwen.max())
      }
    }
    if (!qwenKey) {
      throw new Error('Qwen API key not configured')
    }
    switch (tier) {
      case 'nano': return getQwenTurbo(qwenKey)
      case 'mid': return getQwen3_235B(qwenKey)
      case 'heavy': return getQwen3Max(qwenKey)
    }
  }

  const getFallbackModel = (): ResolvedLanguageModel => {
    if (gatewayUrl && geminiKey) {
      const gatewayConfig: AIGatewayConfig = {
        routeId: env.AI_GATEWAY_ROUTE_ID,
        guardrailsProfileId: env.AI_GATEWAY_GUARDRAILS_PROFILE_ID,
        requestIntent: options?.requestIntent,
        commandTier: tier,
        routeClass: options?.routeClass,
        tenantId: options?.tenantId,
        tenantSlug: options?.tenantSlug,
      }
      const providers = createGatewayProviders(qwenKey, geminiKey, gatewayUrl, gatewayConfig)
      switch (tier) {
        case 'nano':
        case 'mid': return asResolvedLanguageModel(providers.gemini.flash2())
        case 'heavy': return asResolvedLanguageModel(providers.gemini.flash25())
      }
    }
    if (!geminiKey) {
      throw new Error('Gemini API key not configured')
    }
    switch (tier) {
      case 'nano':
      case 'mid': return getGemini2Flash(geminiKey)
      case 'heavy': return getGemini25Flash(geminiKey)
    }
  }

  if (gatewayUrl && (qwenKey || geminiKey)) {
    if (qwenKey && geminiKey) {
      return createFailoverModel(getPrimaryModel, getFallbackModel, tier)
    }
    
    if (qwenKey) {
      return getPrimaryModel()
    }
    
    if (geminiKey) {
      return getFallbackModel()
    }
  }

  if (qwenKey && geminiKey) {
    return createFailoverModel(getPrimaryModel, getFallbackModel, tier)
  }

  if (qwenKey) {
    return getPrimaryModel()
  }

  if (geminiKey) {
    return getFallbackModel()
  }

  throw new Error(
    'No AI provider configured. Set either QWEN_API_KEY or GEMINI_API_KEY environment variable.'
  )
}

// fallow-ignore-next-line unused-export
export function hasAIProvider(env: AIEnv): boolean {
  return Boolean(env.QWEN_API_KEY || env.GEMINI_API_KEY)
}

// fallow-ignore-next-line unused-export
export function getPrimaryProvider(env: AIEnv): 'qwen' | 'gemini' | 'none' {
  if (env.QWEN_API_KEY) return 'qwen'
  if (env.GEMINI_API_KEY) return 'gemini'
  return 'none'
}
