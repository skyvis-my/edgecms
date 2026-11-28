import { createOpenAI } from '@ai-sdk/openai'


function createGeminiProvider(apiKey: string, baseURL?: string) {
  return createOpenAI({
    apiKey,
    baseURL: baseURL ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
  })
}

export function getGemini2Flash(apiKey: string) {
  const provider = createGeminiProvider(apiKey)
  return provider('gemini-2.0-flash')
}

export function getGemini25Flash(apiKey: string) {
  const provider = createGeminiProvider(apiKey)
  return provider('gemini-2.5-flash')
}
