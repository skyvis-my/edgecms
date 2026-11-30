import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai'
import type { LanguageModel } from 'ai'

/**
 * Google Gemini AI Provider Configuration
 *
 * Configured via Google's official OpenAI-compatible endpoint:
 * https://generativelanguage.googleapis.com/v1beta/openai
 *
 * Eliminates vendor-specific Google SDK transport bloat while preserving full model support.
 */

/**
 * Provider-backed Gemini model instance.
 *
 * The provider call returns `LanguageModelV3` from `@ai-sdk/provider`, a transitive
 * dependency whose installed location is not a portable module specifier for
 * declaration emit (TS2742). `Exclude<LanguageModel, string>` names the same value
 * surface through the direct `ai` dependency and matches the type consumers
 * (`providers/registry.ts`) already require.
 */
type GeminiLanguageModel = Exclude<LanguageModel, string>

/**
 * Create a Gemini provider instance using OpenAI-compatible transport.
 *
 * @param apiKey - Google AI API key (from GEMINI_API_KEY environment variable)
 * @param baseURL - Optional custom base URL or AI gateway prefix
 * @returns OpenAI-compatible provider instance pointing to Gemini
 */
export function createGeminiProvider(apiKey: string, baseURL?: string): OpenAIProvider {
  return createOpenAI({
    apiKey,
    baseURL: baseURL ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
  })
}

/**
 * Get Gemini 2.0 Flash model (nano/mid tier)
 *
 * Fast, efficient model for quick tasks and high-volume usage.
 *
 * @param apiKey - Google AI API key
 */
export function getGemini2Flash(apiKey: string): GeminiLanguageModel {
  const provider = createGeminiProvider(apiKey)
  return provider('gemini-2.0-flash')
}

/**
 * Get Gemini 2.5 Flash model (heavy tier)
 *
 * Enhanced flash model with improved reasoning capabilities.
 *
 * @param apiKey - Google AI API key
 */
export function getGemini25Flash(apiKey: string): GeminiLanguageModel {
  const provider = createGeminiProvider(apiKey)
  return provider('gemini-2.5-flash')
}
