import { createOpenAI } from '@ai-sdk/openai'


function createQwenProvider(apiKey: string) {
  return createOpenAI({
    apiKey,
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  })
}

export function getQwenTurbo(apiKey: string) {
  const provider = createQwenProvider(apiKey)
  return provider('qwen-turbo')
}

export function getQwen3_235B(apiKey: string) {
  const provider = createQwenProvider(apiKey)
  return provider('qwen3-235b-a22b')
}

export function getQwen3Max(apiKey: string) {
  const provider = createQwenProvider(apiKey)
  return provider('qwen3-max')
}
