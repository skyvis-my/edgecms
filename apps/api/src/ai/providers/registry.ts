import type { LanguageModel } from 'ai'
import { createGatewayProviders, type AIGatewayConfig } from '../gateway/ai-gateway.service'
import { getGemini2Flash, getGemini25Flash } from './gemini'
import { getQwen3_235B, getQwen3Max, getQwenTurbo } from './qwen'

/**
 * AI Provider Registry
 *
 * Provides tier-based model selection with primary (Qwen) and fallback (Gemini) providers.
 * Automatically routes all LLM calls through Cloudflare AI Gateway when configured.
 *
 * Environment variables:
 *   - QWEN_API_KEY: Primary provider (DashScope)
 *   - GEMINI_API_KEY: Fallback provider (Google AI)
 *   - AI_GATEWAY_URL: Optional Cloudflare AI Gateway URL for caching, rate limiting, and observability
 */

/**
 * Model tier for selecting appropriate AI model based on task complexity.
 *
 * - nano: Fast, efficient models for simple tasks (Qwen Turbo / Gemini 2.0 Flash)
 * - mid: Balanced models for general-purpose tasks (Qwen3 235B / Gemini 2.0 Flash)
 * - heavy: Most capable models for complex reasoning (Qwen3 Max / Gemini 2.5 Flash)
 */
export type ModelTier = 'nano' | 'mid' | 'heavy'

/**
 * Environment interface for AI provider configuration.
 */
export interface AIEnv {
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
}

/**
 * Get an AI model based on tier and available API keys.
 *
 * Selection logic:
 * 1. If AI_GATEWAY_URL is configured, route through Cloudflare AI Gateway
 * 2. If QWEN_API_KEY is available, use Qwen as primary provider
 * 3. If QWEN_API_KEY is not available but GEMINI_API_KEY is, use Gemini
 * 4. If neither is available, throw an error
 *
 * @param tier - Model tier (nano, mid, heavy)
 * @param env - Environment containing API keys and gateway URL
 * @returns Language model instance
 * @throws Error if no API keys are configured
 */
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

  // Use gateway providers if gateway URL is configured
  if (gatewayUrl && (qwenKey || geminiKey)) {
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

    // Primary provider: Qwen (DashScope)
    if (qwenKey) {
      switch (tier) {
        case 'nano':
          return providers.qwen.turbo()
        case 'mid':
          return providers.qwen.mid()
        case 'heavy':
          return providers.qwen.max()
      }
    }

    // Fallback provider: Gemini
    if (geminiKey) {
      switch (tier) {
        case 'nano':
        case 'mid':
          return providers.gemini.flash2()
        case 'heavy':
          return providers.gemini.flash25()
      }
    }
  }

  // Direct access (no gateway) - legacy behavior
  // Primary provider: Qwen (DashScope)
  if (qwenKey) {
    switch (tier) {
      case 'nano':
        return getQwenTurbo(qwenKey)
      case 'mid':
        return getQwen3_235B(qwenKey)
      case 'heavy':
        return getQwen3Max(qwenKey)
    }
  }

  // Fallback provider: Gemini
  if (geminiKey) {
    switch (tier) {
      case 'nano':
      case 'mid':
        // Use Gemini 2.0 Flash for both nano and mid tiers
        return getGemini2Flash(geminiKey)
      case 'heavy':
        return getGemini25Flash(geminiKey)
    }
  }

  throw new Error(
    'No AI provider configured. Set either QWEN_API_KEY or GEMINI_API_KEY environment variable.'
  )
}

/**
 * Check if any AI provider is configured.
 *
 * @param env - Environment containing API keys
 * @returns true if at least one provider is available
 */
export function hasAIProvider(env: AIEnv): boolean {
  return Boolean(env.QWEN_API_KEY || env.GEMINI_API_KEY)
}

/**
 * Get the name of the currently active primary provider.
 *
 * @param env - Environment containing API keys
 * @returns Provider name or 'none' if no provider is configured
 */
export function getPrimaryProvider(env: AIEnv): 'qwen' | 'gemini' | 'none' {
  if (env.QWEN_API_KEY) return 'qwen'
  if (env.GEMINI_API_KEY) return 'gemini'
  return 'none'
}
