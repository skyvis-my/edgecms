import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import type { CommandEnvelope } from './command-builder'

/**
 * Command execution response from the API
 */
export type CommandResult = {
  commandId: string
  type: string
  status: 'success' | 'error'
  data?: unknown
  diff?: DiffEntry[]
  executedAt: string
}

/**
 * Diff entry structure from the backend
 */
export type DiffEntry = {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

/**
 * Error response from a failed command
 */
export type CommandError = {
  code: string
  message: string
}

/**
 * Hook to execute a command via the commands endpoint
 *
 * Posts the command envelope to `/api/admin/commands` and handles:
 * - Success responses
 * - Version conflict errors (409)
 * - General errors
 */
export function useExecuteCommand() {
  return useMutation({
    mutationFn: async (envelope: CommandEnvelope): Promise<CommandResult> => {
      const response = await apiClient.post<CommandResult>('/admin/commands', envelope)
      return response.data
    },
    onError: (error: Error) => {
      // Check if this is a version conflict error
      const axiosError = error as { response?: { status: number } }
      if (axiosError.response?.status === 409) {
        toast.error('This entry was modified by someone else. Please refresh and try again.')
      } else {
        toast.error(`Command failed: ${error.message}`)
      }
    },
  })
}

/**
 * Hook to execute a dry-run command (preview changes without executing)
 *
 * Sets `dryRun: true` on the envelope and returns diff entries instead
 * of executing the command.
 */
export function useDryRunCommand() {
  return useMutation({
    mutationFn: async (envelope: CommandEnvelope): Promise<DiffEntry[]> => {
      const dryRunEnvelope: CommandEnvelope = {
        ...envelope,
        dryRun: true,
      }

      const response = await apiClient.post<CommandResult>('/admin/commands', dryRunEnvelope)
      return response.data.diff || []
    },
    onError: (error: Error) => {
      toast.error(`Preview failed: ${error.message}`)
    },
  })
}
