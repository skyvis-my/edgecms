import { entriesService } from '@/entries/entries.service'
import type { EntryRow } from '@/entries/entries.repository'
import { validateTransition } from '@/scheduling/lifecycle.service'
import type { CommandContext } from '../engine'

type GateFailure = { success: false; error: { code: string; message: string } }

type EntrySnapshot = {
  entry: EntryRow
  currentStatus: string
  before: Record<string, unknown>
}

export async function loadEntrySnapshot(
  ctx: CommandContext,
  entryId: string
): Promise<({ success: true } & EntrySnapshot) | GateFailure> {
  const result = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!result.success) {
    return { success: false, error: result.error }
  }
  return {
    success: true,
    entry: result.data,
    currentStatus: result.data.status,
    before: result.data as unknown as Record<string, unknown>,
  }
}

export function checkTransition(currentStatus: string, toStatus: string): GateFailure | null {
  const transition = validateTransition(currentStatus, toStatus)
  if (transition.valid) {
    return null
  }
  return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
}

export async function updateEntry(
  ctx: CommandContext,
  entryId: string,
  patch: Record<string, unknown>,
  optimisticVersion?: number
): Promise<({ success: true; data: Record<string, unknown> }) | GateFailure> {
  const result = await entriesService.update(
    ctx.db,
    entryId,
    patch,
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )
  if (!result.success) {
    return { success: false, error: result.error }
  }
  return { success: true, data: result.data as unknown as Record<string, unknown> }
}
