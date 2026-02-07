import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ApiClientError } from '@/lib/api-error'
import { edenPost } from '@/lib/eden-client'
import type { CommandEnvelope } from './command-builder'

/**
 * Command execution response from the API
 */
export type CommandResult = {
  commandId: string
  type: string
  status: 'success' | 'failed' | 'dry_run'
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
      return edenPost<CommandResult>('/admin/commands', envelope)
    },
    onError: (error: Error) => {
      // Check if this is a version conflict error
      if (error instanceof ApiClientError && error.status === 409) {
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

      const response = await edenPost<CommandResult>('/admin/commands', dryRunEnvelope)
      return response.diff || []
    },
    onError: (error: Error) => {
      toast.error(`Preview failed: ${error.message}`)
    },
  })
}
