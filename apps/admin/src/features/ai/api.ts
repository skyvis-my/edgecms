import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { CommandEnvelope } from '@/features/commands/command-builder'
import type { CommandResult } from '@/features/commands/use-execute-command'
import { edenPost } from '@/lib/eden-client'

/**
 * Request payload for AI command generation
 */
export type AiCommandRequest = {
  prompt: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  dryRun?: boolean
}

/**
 * Response from AI command generation
 */
export type AiCommandResponse = {
  commands: CommandEnvelope[]
  explanation: string
  results?: CommandResult[]
}

/**
 * Hook to generate commands from natural language prompt
 *
 * Posts to `/api/admin/ai/command` and returns:
 * - commands: Array of command envelopes to preview/execute
 * - explanation: Human-readable explanation of what the AI understood
 * - results: (Optional) If dryRun=false, the execution results
 */
export function useAiCommand() {
  return useMutation({
    mutationFn: async (request: AiCommandRequest): Promise<AiCommandResponse> => {
      return edenPost<AiCommandResponse>('/admin/ai/command', request)
    },
    onError: (error: Error) => {
      toast.error(`AI command failed: ${error.message}`)
    },
  })
}
