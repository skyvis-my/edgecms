import type { Table } from '@tanstack/react-table'
import { Send, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { DataTableBulkActions as BulkActionsToolbar } from '@/components/data-table'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { Entry } from '../api/entries-api'
import { usePublishEntry, useUnpublishEntry } from '../api/entries-api'

type EntriesBulkActionsProps<TData> = {
  table: Table<TData>
}

export function EntriesBulkActions<TData>({ table }: EntriesBulkActionsProps<TData>) {
  const [isProcessing, setIsProcessing] = useState(false)
  const publishEntry = usePublishEntry()
  const unpublishEntry = useUnpublishEntry()

  const selectedRows = table.getFilteredSelectedRowModel().rows
  const selectedEntries = selectedRows.map((r) => r.original as unknown as Entry)

  // R40 PE-42 (SAAS parity): attempt each entry independently — one
  // invalid transition (e.g. archived -> published) must not abort the
  // batch and lose the completed outcomes. Failures are reported by
  // slug; the selection is kept when anything failed so it can retry.
  const handleBulkPublish = async () => {
    if (selectedEntries.length === 0) return
    setIsProcessing(true)
    const toastId = toast.loading(`Publishing ${selectedEntries.length} entries...`)
    const succeeded: string[] = []
    const failed: string[] = []
    const queued: string[] = [] // PE-275
    for (const entry of selectedEntries) {
      if (entry.status === 'published') continue
      if (entry.status !== 'draft' && entry.status !== 'scheduled') {
        failed.push(entry.slug)
        continue
      }
      try {
        const result = await publishEntry.mutateAsync({ id: entry.id, optimisticVersion: entry.version })
        // PE-275: offline-queued commands resolve without reaching the
        // server — counting them as published lied to the user.
        if ((result as { status?: string } | undefined)?.status === 'queued') {
          queued.push(entry.slug)
        } else {
          succeeded.push(entry.slug)
        }
      } catch {
        failed.push(entry.slug)
      }
    }
    if (queued.length > 0 && succeeded.length === 0 && failed.length === 0) {
      toast.info(`Queued ${queued.length} publish${queued.length !== 1 ? 'es' : ''} for offline sync — nothing reached the server yet`, {
        id: toastId,
      })
    } else if (failed.length === 0 && succeeded.length > 0) {
      toast.success(`Published ${succeeded.length} entr${succeeded.length !== 1 ? 'ies' : 'y'}`, {
        id: toastId,
      })
      if (queued.length > 0) {
        toast.info(`Queued ${queued.length} more for offline sync`, { id: toastId })
      }
      if (queued.length === 0) table.resetRowSelection()
    } else if (succeeded.length === 0 && failed.length === 0 && queued.length === 0) {
      // R42 PE-183: every selected row was skipped (wrong status) — a
      // zero-action success toast reads as work done.
      toast.info(`No entries changed — none were in a publishable state`, { id: toastId })
    } else {
      toast.error(
        `Published ${succeeded.length} of ${selectedEntries.length}; failed: ${failed.join(', ')}`,
        { id: toastId }
      )
    }
    setIsProcessing(false)
  }

  const handleBulkUnpublish = async () => {
    if (selectedEntries.length === 0) return
    setIsProcessing(true)
    const toastId = toast.loading(`Unpublishing ${selectedEntries.length} entries...`)
    const succeeded: string[] = []
    const failed: string[] = []
    const queued: string[] = [] // PE-275
    for (const entry of selectedEntries) {
      if (entry.status !== 'published') continue
      try {
        const result = await unpublishEntry.mutateAsync({ id: entry.id, optimisticVersion: entry.version })
        if ((result as { status?: string } | undefined)?.status === 'queued') {
          queued.push(entry.slug)
        } else {
          succeeded.push(entry.slug)
        }
      } catch {
        failed.push(entry.slug)
      }
    }
    if (queued.length > 0 && succeeded.length === 0 && failed.length === 0) {
      toast.info(`Queued ${queued.length} unpublish${queued.length !== 1 ? 'es' : ''} for offline sync — nothing reached the server yet`, {
        id: toastId,
      })
    } else if (failed.length === 0 && succeeded.length > 0) {
      toast.success(`Unpublished ${succeeded.length} entr${succeeded.length !== 1 ? 'ies' : 'y'}`, {
        id: toastId,
      })
      if (queued.length > 0) {
        toast.info(`Queued ${queued.length} more for offline sync`, { id: toastId })
      }
      if (queued.length === 0) table.resetRowSelection()
    } else if (succeeded.length === 0 && failed.length === 0) {
      // R42 PE-183: every selected row was skipped (wrong status) — a
      // zero-action success toast reads as work done.
      toast.info(`No entries changed — none were in a unpublishable state`, { id: toastId })
    } else {
      toast.error(
        `Unpublished ${succeeded.length} of ${selectedEntries.length}; failed: ${failed.join(', ')}`,
        { id: toastId }
      )
    }
    setIsProcessing(false)
  }

  return (
    <BulkActionsToolbar table={table} entityName='entry'>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant='outline'
            size='sm'
            className='h-8'
            onClick={handleBulkPublish}
            disabled={isProcessing}
          >
            <Send className='mr-1.5 size-3.5 text-green-600' />
            Publish
          </Button>
        </TooltipTrigger>
        <TooltipContent>Publish selected entries</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant='outline'
            size='sm'
            className='h-8'
            onClick={handleBulkUnpublish}
            disabled={isProcessing}
          >
            <Undo2 className='mr-1.5 size-3.5 text-amber-600' />
            Unpublish
          </Button>
        </TooltipTrigger>
        <TooltipContent>Unpublish selected entries back to draft</TooltipContent>
      </Tooltip>
    </BulkActionsToolbar>
  )
}
