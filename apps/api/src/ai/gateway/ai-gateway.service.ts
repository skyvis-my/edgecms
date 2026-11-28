import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModel } from 'ai'
import { incrementMetric } from '@/observability/metrics'


export interface AIGatewayConfig {
  gatewayUrl?: string
  cacheTtl?: number
  skipCache?: boolean
  tenantId?: string
  routeId?: string
  guardrailsProfileId?: string
  requestIntent?: string
  commandTier?: string
  routeClass?: string
  tenantSlug?: string
}

export interface AIRequestMetadata {
  promptHash: string
  modelName: string
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  latencyMs?: number
  cached?: boolean
  tenantId?: string
  tenantSlug?: string
  requestIntent?: string
  commandTier?: string
  routeClass?: string
  routeId?: string
  guardrailsProfileId?: string
  timestamp: string
}

export function createGatewayOpenAIProvider(
  apiKey: string,
  originalBaseUrl: string,
  gatewayUrl?: string,
  headers?: Record<string, string>
) {
  const baseURL = gatewayUrl
    ? `${gatewayUrl.replace(/\/$/, '')}/${originalBaseUrl.replace(/^https?:\/\//, '')}`
    : originalBaseUrl

  return createOpenAI({
    apiKey,
    baseURL,
    headers,
  })
}

export function createGatewayGeminiProvider(
  apiKey: string,
  gatewayUrl?: string,
  headers?: Record<string, string>
) {
  return createGatewayOpenAIProvider(
    apiKey,
    'https://generativelanguage.googleapis.com/v1beta/openai',
    gatewayUrl,
    headers
  )
}

export function createGatewayCacheHeaders(config: AIGatewayConfig): Record<string, string> {
  const headers: Record<string, string> = {}

  if (config.cacheTtl !== undefined) {
    headers['cf-aig-cache-ttl'] = config.cacheTtl.toString()
  }

  if (config.skipCache) {
    headers['cf-aig-skip-cache'] = 'true'
  }

  return headers
}

export function createGatewayMetadataHeaders(config: AIGatewayConfig): Record<string, string> {
  const headers: Record<string, string> = {}

  if (config.routeId) {
    headers['cf-aig-route-id'] = config.routeId
  }

  if (config.guardrailsProfileId) {
    headers['cf-aig-guardrails-profile-id'] = config.guardrailsProfileId
  }

  if (config.requestIntent) {
    headers['x-edgecms-ai-intent'] = config.requestIntent
  }

  if (config.commandTier) {
    headers['x-edgecms-ai-command-tier'] = config.commandTier
  }

  if (config.routeClass) {
    headers['x-edgecms-ai-route-class'] = config.routeClass
  }

  if (config.tenantId) {
    headers['x-edgecms-tenant-id'] = config.tenantId
  }

  if (config.tenantSlug) {
    headers['x-edgecms-tenant-slug'] = config.tenantSlug
  }

  return headers
}

export function hashPrompt(prompt: string | unknown[]): string {
  const str = typeof prompt === 'string' ? prompt : JSON.stringify(prompt)

  let hash = 2166136261
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }

  return (hash >>> 0).toString(36)
}

export function logAIRequest(metadata: AIRequestMetadata): void {
  console.log(
    JSON.stringify({
      type: 'ai_request',
      ...metadata,
    })
  )
  incrementMetric('ai_gateway_requests_total')
  incrementMetric('ai_gateway_requests_total_by_model', { model: metadata.modelName })
}

export interface GatewayProviders {
  qwen: {
    turbo: () => LanguageModel
    mid: () => LanguageModel
    max: () => LanguageModel
  }
  gemini: {
    flash2: () => LanguageModel
    flash25: () => LanguageModel
  }
}

export function createGatewayProviders(
  qwenApiKey?: string,
  geminiApiKey?: string,
  gatewayUrl?: string,
  config?: AIGatewayConfig
): GatewayProviders {
  const headers = {
    ...createGatewayCacheHeaders(config ?? {}),
    ...createGatewayMetadataHeaders(config ?? {}),
  }

  const providers: GatewayProviders = {
    qwen: {
      turbo: () => {
        throw new Error('Qwen API key not configured')
      },
      mid: () => {
        throw new Error('Qwen API key not configured')
      },
      max: () => {
        throw new Error('Qwen API key not configured')
      },
    },
    gemini: {
      flash2: () => {
        throw new Error('Gemini API key not configured')
      },
      flash25: () => {
        throw new Error('Gemini API key not configured')
      },
    },
  }

  if (qwenApiKey) {
    const qwenProvider = createGatewayOpenAIProvider(
      qwenApiKey,
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      gatewayUrl,
      headers
    )

    providers.qwen = {
      turbo: () => qwenProvider('qwen-turbo'),
      mid: () => qwenProvider('qwen3-235b-a22b'),
      max: () => qwenProvider('qwen3-max'),
    }
  }

  if (geminiApiKey) {
    const geminiProvider = createGatewayGeminiProvider(geminiApiKey, gatewayUrl, headers)

    providers.gemini = {
      flash2: () => geminiProvider('gemini-2.0-flash'),
      flash25: () => geminiProvider('gemini-2.5-flash'),
    }
  }

  return providers
}
