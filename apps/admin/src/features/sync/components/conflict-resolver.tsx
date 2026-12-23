import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { logger } from '@/lib/logger'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { type CommandQueueItem, db } from '../local-db'
import { queueCommand } from '../queue-command'
import { commandScopeOf } from '../command-scope'
import { triggerSync } from '../sync-scheduler'
import { useSyncStore } from '../sync-store'

type ConflictResolverProps = {
  conflict: CommandQueueItem
  open: boolean
  onClose: () => void
}

type FieldChoice = 'local' | 'server'

export function ConflictResolver({ conflict, open, onClose }: ConflictResolverProps) {
  const [fieldChoices, setFieldChoices] = useState<Record<string, FieldChoice>>({})
  const [resolving, setResolving] = useState(false)
  const syncStore = useSyncStore()

  const envelope = conflict.envelope as {
    type?: string
    payload?: { data?: Record<string, unknown> }
  }
  const localData = envelope.payload?.data || {}
  // R9 P1-18: httpMutation conflicts carry {method,path,body} — there are
  // no entry fields to merge. The field-merge path queued an envelope with
  // an added empty `data` and the ORIGINAL body, replaying the same 4xx
  // forever; there was also no discard affordance at all. Offer explicit
  // Retry (re-queue as pending, attempts reset) / Discard instead.
  const httpPayload = envelope.type === 'httpMutation'
    ? (envelope.payload as unknown as { method?: string; path?: string } | undefined)
    : undefined
  const isHttpMutation = typeof httpPayload?.path === 'string'

  const handleRetryHttpMutation = async () => {
    if (conflict.id === undefined) return
    setResolving(true)
    try {
      await db.commandQueue.update(conflict.id, {
        status: 'pending',
        error: undefined,
        httpMutationRetries: 0,
      })
      await syncStore.refreshCounts()
      onClose()
      await triggerSync()
      toast.success('Queued for retry', {
        description: 'The offline change will be replayed again.',
      })
    } catch (error) {
      logger.error('Failed to retry httpMutation conflict:', error)
      toast.error('Retry failed', {
        description: error instanceof Error ? error.message : 'Unknown error',
      })
    } finally {
      setResolving(false)
    }
  }

  const handleDiscardConflict = async () => {
    if (conflict.id === undefined) return
    setResolving(true)
    try {
      await db.commandQueue.delete(conflict.id)
      await syncStore.refreshCounts()
      onClose()
      toast.success('Change discarded', {
        description: 'The queued offline change was dropped.',
      })
    } catch (error) {
      logger.error('Failed to discard conflict:', error)
      toast.error('Discard failed', {
        description: error instanceof Error ? error.message : 'Unknown error',
      })
    } finally {
      setResolving(false)
    }
  }
  const serverEntry = (conflict.serverState as { entry?: { data?: Record<string, unknown> } })
    ?.entry
  const serverState = serverEntry?.data || {}

  const allFields = Array.from(
    new Set([...Object.keys(localData), ...Object.keys(serverState)])
  ).sort()

  const handleFieldChoice = (field: string, choice: FieldChoice) => {
    setFieldChoices((prev) => ({ ...prev, [field]: choice }))
  }

  const handleKeepAllLocal = () => {
    const choices: Record<string, FieldChoice> = {}
    for (const field of allFields) {
      choices[field] = 'local'
    }
    setFieldChoices(choices)
  }

  const handleKeepAllServer = () => {
    const choices: Record<string, FieldChoice> = {}
    for (const field of allFields) {
      choices[field] = 'server'
    }
    setFieldChoices(choices)
  }

  const handleApplyMerge = async () => {
    setResolving(true)

    try {
      const mergedData: Record<string, unknown> = {}

      for (const field of allFields) {
        const choice = fieldChoices[field] || 'local' // Default to local if no choice
        if (choice === 'local') {
          if (field in localData) {
            mergedData[field] = localData[field]
          }
        } else {
          if (field in serverState) {
            mergedData[field] = serverState[field]
          }
        }
      }

      const serverVersion =
        (conflict.serverState as { version?: number })?.version ??
        (conflict.serverState as { entry?: { version?: number } })?.entry?.version

      // R7 P1 (SAAS parity): refresh optimisticVersion from the server
      // row — replaying the stale envelope version re-conflicts forever.
      const mergedEnvelope = {
        ...envelope,
        optimisticVersion:
          typeof serverVersion === 'number'
            ? serverVersion
            : (envelope as { optimisticVersion?: number }).optimisticVersion,
        // R34 P2-3: payload changed, so the stored idempotency key must
        // rotate — replaying merged content under the old key wedges on
        // IDEMPOTENCY_CONFLICT forever (hash mismatch, no serverState).
        idempotencyKey: crypto.randomUUID(),
        payload: {
          ...envelope.payload,
          data: mergedData,
        },
      }

      await queueCommand(mergedEnvelope as never, commandScopeOf(conflict))

      if (conflict.id !== undefined) {
        await db.commandQueue.delete(conflict.id)
      }

      await syncStore.refreshCounts()

      await triggerSync()

      toast.success('Conflict resolved', {
        description: 'Your merged changes have been queued for sync.',
      })

      onClose()
    } catch (error) {
      logger.error('Failed to resolve conflict:', error)
      toast.error('Failed to resolve conflict', {
        description: error instanceof Error ? error.message : 'Unknown error',
      })
    } finally {
      setResolving(false)
    }
  }

  const formatValue = (value: unknown): string => {
    if (value === null || value === undefined) {
      return '—'
    }
    if (typeof value === 'object') {
      return JSON.stringify(value, null, 2)
    }
    return String(value)
  }

  const fieldsWithDifferences = allFields.filter((field) => {
    return JSON.stringify(localData[field]) !== JSON.stringify(serverState[field])
  })

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className='max-w-5xl max-h-[90vh] overflow-hidden flex flex-col'>
        <DialogHeader>
          <DialogTitle>Resolve Sync Conflict</DialogTitle>
          <DialogDescription>
            {isHttpMutation
              ? 'This offline change was rejected by the server and cannot be field-merged. Retry it as-is, or discard it.'
              : 'Choose which version to keep for each field, or select all local/server changes at once.'}
          </DialogDescription>
          {isHttpMutation && (
            <div className='rounded-md border p-3 text-sm space-y-1'>
              <div className='font-mono'>
                {httpPayload?.method ?? '?'} {httpPayload?.path}
              </div>
              {conflict.error && <div className='text-destructive'>{conflict.error}</div>}
            </div>
          )}
        </DialogHeader>

        {!isHttpMutation && (
        <Tabs defaultValue='diff' className='flex-1 overflow-hidden flex flex-col'>
          <TabsList>
            <TabsTrigger value='diff'>Differences ({fieldsWithDifferences.length})</TabsTrigger>
            <TabsTrigger value='all'>All Fields ({allFields.length})</TabsTrigger>
          </TabsList>

          <TabsContent value='diff' className='flex-1 overflow-y-auto'>
            {fieldsWithDifferences.length === 0 ? (
              <p className='text-muted-foreground text-center py-8'>No differences detected.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className='w-[200px]'>Field</TableHead>
                    <TableHead>Local Value</TableHead>
                    <TableHead>Server Value</TableHead>
                    <TableHead className='w-[150px]'>Choice</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {fieldsWithDifferences.map((field) => (
                    <TableRow key={field}>
                      <TableCell className='font-mono text-sm font-semibold align-top'>
                        {field}
                      </TableCell>
                      <TableCell className='align-top'>
                        {field in localData ? (
                          <div className='bg-blue-50 dark:bg-blue-950/20 px-2 py-1 rounded text-sm'>
                            <pre className='whitespace-pre-wrap text-xs'>
                              {formatValue(localData[field])}
                            </pre>
                          </div>
                        ) : (
                          <span className='text-muted-foreground'>—</span>
                        )}
                      </TableCell>
                      <TableCell className='align-top'>
                        {field in serverState ? (
                          <div className='bg-green-50 dark:bg-green-950/20 px-2 py-1 rounded text-sm'>
                            <pre className='whitespace-pre-wrap text-xs'>
                              {formatValue(serverState[field])}
                            </pre>
                          </div>
                        ) : (
                          <span className='text-muted-foreground'>—</span>
                        )}
                      </TableCell>
                      <TableCell className='align-top'>
                        <RadioGroup
                          value={fieldChoices[field] || 'local'}
                          onValueChange={(value) => handleFieldChoice(field, value as FieldChoice)}
                        >
                          <div className='flex items-center space-x-2'>
                            <RadioGroupItem value='local' id={`${field}-local`} />
                            <Label htmlFor={`${field}-local`} className='text-xs'>
                              Local
                            </Label>
                          </div>
                          <div className='flex items-center space-x-2'>
                            <RadioGroupItem value='server' id={`${field}-server`} />
                            <Label htmlFor={`${field}-server`} className='text-xs'>
                              Server
                            </Label>
                          </div>
                        </RadioGroup>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </TabsContent>

          <TabsContent value='all' className='flex-1 overflow-y-auto'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className='w-[200px]'>Field</TableHead>
                  <TableHead>Local Value</TableHead>
                  <TableHead>Server Value</TableHead>
                  <TableHead className='w-[150px]'>Choice</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {allFields.map((field) => {
                  const isDifferent =
                    JSON.stringify(localData[field]) !== JSON.stringify(serverState[field])
                  return (
                    <TableRow key={field}>
                      <TableCell className='font-mono text-sm font-semibold align-top'>
                        {field}
                        {isDifferent && (
                          <Badge variant='destructive' className='ml-2 text-xs'>
                            diff
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className='align-top'>
                        {field in localData ? (
                          <div
                            className={`px-2 py-1 rounded text-sm ${
                              isDifferent
                                ? 'bg-blue-50 dark:bg-blue-950/20'
                                : 'bg-muted dark:bg-muted/50'
                            }`}
                          >
                            <pre className='whitespace-pre-wrap text-xs'>
                              {formatValue(localData[field])}
                            </pre>
                          </div>
                        ) : (
                          <span className='text-muted-foreground'>—</span>
                        )}
                      </TableCell>
                      <TableCell className='align-top'>
                        {field in serverState ? (
                          <div
                            className={`px-2 py-1 rounded text-sm ${
                              isDifferent
                                ? 'bg-green-50 dark:bg-green-950/20'
                                : 'bg-muted dark:bg-muted/50'
                            }`}
                          >
                            <pre className='whitespace-pre-wrap text-xs'>
                              {formatValue(serverState[field])}
                            </pre>
                          </div>
                        ) : (
                          <span className='text-muted-foreground'>—</span>
                        )}
                      </TableCell>
                      <TableCell className='align-top'>
                        <RadioGroup
                          value={fieldChoices[field] || 'local'}
                          onValueChange={(value) => handleFieldChoice(field, value as FieldChoice)}
                        >
                          <div className='flex items-center space-x-2'>
                            <RadioGroupItem value='local' id={`${field}-local-all`} />
                            <Label htmlFor={`${field}-local-all`} className='text-xs'>
                              Local
                            </Label>
                          </div>
                          <div className='flex items-center space-x-2'>
                            <RadioGroupItem value='server' id={`${field}-server-all`} />
                            <Label htmlFor={`${field}-server-all`} className='text-xs'>
                              Server
                            </Label>
                          </div>
                        </RadioGroup>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </TabsContent>
        </Tabs>
        )}

        <DialogFooter className='flex-shrink-0 gap-2'>
          <Button type='button' variant='outline' onClick={onClose} disabled={resolving}>
            Cancel
          </Button>
          {isHttpMutation ? (
            <>
              <Button
                type='button'
                variant='outline'
                onClick={handleDiscardConflict}
                disabled={resolving}
              >
                Discard Change
              </Button>
              <Button type='button' onClick={handleRetryHttpMutation} disabled={resolving}>
                {resolving ? 'Working...' : 'Retry'}
              </Button>
            </>
          ) : (
            <>
              <Button
                type='button'
                variant='secondary'
                onClick={handleKeepAllLocal}
                disabled={resolving}
              >
                Keep All Local
              </Button>
              <Button
                type='button'
                variant='secondary'
                onClick={handleKeepAllServer}
                disabled={resolving}
              >
                Keep All Server
              </Button>
              <Button type='button' onClick={handleApplyMerge} disabled={resolving}>
                {resolving ? 'Resolving...' : 'Apply Merge'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
