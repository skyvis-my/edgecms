import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { canQueueOfflineMutation } from '@/features/sync/offline-http-queue'
import { queueCommand } from '@/features/sync/queue-command'
import { commandScopeForTenant } from '@/features/sync/command-scope'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { triggerSyncLazy } from '@/features/sync/trigger-sync-lazy'
import { ApiClientError } from '@/lib/api-error'
import { edenPost } from '@/lib/eden-client'
import { readCachedSession } from '@/lib/session-fetch'
import type { CommandEnvelope } from './command-builder'
import { logger } from '@/lib/logger'

export type CommandResult = {
  commandId: string
  type: string
  status: 'success' | 'failed' | 'dry_run' | 'queued'
  data?: unknown
  diff?: DiffEntry[]
  executedAt: string
}

export type DiffEntry = {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

export function useExecuteCommand() {
  return useMutation({
    mutationFn: async (envelope: CommandEnvelope): Promise<CommandResult> => {
      // Ticket 7: capture the scope when the mutation starts so a tenant
      // switch while the request is in flight cannot re-home the offline
      // replay under the new tenant.
      const capturedScope = commandScopeForTenant(getCurrentTenantSlug())
      const capturedOwnerIdRaw = readCachedSession()?.user?.id
      const capturedOwnerId =
        typeof capturedOwnerIdRaw === 'string' && capturedOwnerIdRaw.length > 0
          ? capturedOwnerIdRaw
          : undefined
      // R33 P2 (#12): mint the idempotency key BEFORE first dispatch so a
      // lost-response queue+replay replays under the same key the server
      // may already have committed (no duplicate creates on replay).
      const keyedEnvelope: CommandEnvelope = envelope.idempotencyKey
        ? envelope
        : { ...envelope, idempotencyKey: crypto.randomUUID() }
      try {
        // R35 P1-1: send the envelope key as the header too — the server
        // prefers the header, so a minted header key shadowed the envelope
        // key and offline replay re-executed under a different slot.
        return await edenPost<CommandResult>('/admin/commands', keyedEnvelope, {
          idempotencyKey: keyedEnvelope.idempotencyKey,
        })
      } catch (error) {
        if (!canQueueOfflineMutation(error)) {
          throw error
        }

        await queueCommand(keyedEnvelope, capturedScope, capturedOwnerId)
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          void triggerSyncLazy().catch((syncError) => {
            logger.error('Failed to trigger sync for queued command:', syncError)
          })
        }

        toast.success('Command queued for offline sync')
        return {
          commandId: keyedEnvelope.transactionId ?? crypto.randomUUID(),
          type: envelope.type,
          status: 'queued',
          executedAt: new Date().toISOString(),
        }
      }
    },
    onSuccess: (result) => {
      if (result.status !== 'queued' && typeof navigator !== 'undefined' && navigator.onLine) {
        void triggerSyncLazy().catch((error) => {
          logger.error('Failed to trigger post-command sync:', error)
        })
      }
    },
    onError: (error: Error) => {
      if (error instanceof ApiClientError && error.status === 409) {
        toast.error('This entry was modified by someone else. Please refresh and try again.')
      } else {
        toast.error(`Command failed: ${error.message}`)
      }
    },
  })
}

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
