import { useMutation } from '@tanstack/react-query'
import { edenPost } from '@/lib/eden-client'

/**
 * Command envelope structure matching the API response
 */
export type CommandEnvelope = {
  type: string
  payload: Record<string, unknown>
  metadata?: {
    sequenceId?: number
    dependsOn?: number[]
  }
}

/**
 * AI command interpretation request
 */
export type AICommandRequest = {
  prompt: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  dryRun?: boolean
}

/**
 * AI command interpretation response
 */
export type AICommandResponse = {
  commands: CommandEnvelope[]
  explanation: string
}

/**
 * Hook to interpret commands using AI
 */
export function useAICommand() {
  return useMutation({
    mutationFn: async (request: AICommandRequest) =>
      edenPost<AICommandResponse>('/admin/ai/command', request),
  })
}
