import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
import { logger } from '@/lib/logger'
import {
  type RelationType,
  useEntryRelations,
  useLinkRelation,
  useUnlinkRelation,
} from '../api/relations-api'
import { RelatedEntriesDisplay } from './related-entries-display'
import { RelationPicker } from './relation-picker'

type RelationFieldProps = {
  field: FieldDefinition
  entryId?: string // undefined for new entries
  sourceCollectionId: string
  value: string | string[] // entry IDs
  onChange: (value: string | string[]) => void
}

export function RelationField({
  field,
  entryId,
  sourceCollectionId,
  value,
  onChange,
}: RelationFieldProps) {
  const targetCollectionId = field.options?.targetCollectionId as string | undefined
  const relationType = (field.options?.relationType as RelationType) || 'one-to-many'

  const [localEntryIds, setLocalEntryIds] = useState<string[]>(() => {
    if (!value) return []
    return Array.isArray(value) ? value : [value]
  })

  const { data: existingRelations = [] } = useEntryRelations(
    entryId || '',
    entryId ? field.name : undefined
  )

  const linkMutation = useLinkRelation()
  const unlinkMutation = useUnlinkRelation()

  useEffect(() => {
    if (value !== undefined) {
      const ids = Array.isArray(value) ? value : value ? [value] : []
      setLocalEntryIds(ids)
    }
  }, [value])

  if (!targetCollectionId) {
    return (
      <Alert variant='destructive'>
        <AlertDescription>
          Relation field "{field.name}" is missing targetCollectionId in options.
        </AlertDescription>
      </Alert>
    )
  }

  const linkRelation = (sourceEntryId: string, targetEntryId: string, sortOrder: number) =>
    linkMutation.mutateAsync({
      sourceEntryId,
      targetEntryId,
      sourceCollectionId,
      targetCollectionId,
      relationType,
      fieldName: field.name,
      sortOrder,
    })

  const unlinkRelation = (sourceEntryId: string, targetEntryId: string) =>
    unlinkMutation.mutateAsync({
      sourceEntryId,
      targetEntryId,
      fieldName: field.name,
    })

  const unlinkExistingRelations = async (sourceEntryId: string) => {
    for (const relation of existingRelations) {
      await unlinkRelation(sourceEntryId, relation.targetEntryId)
    }
  }

  const selectOneToOne = async (targetEntryId: string) => {
    // R7 P1 (MAIN parity): snapshot pre-edit state for rollback; the
    // unlink loop used to sit OUTSIDE the try, so a failing unlink threw
    // unhandled with the UI already switched and old links destroyed.
    const prevIds = localEntryIds
    const prevValue = value
    setLocalEntryIds([targetEntryId])
    onChange(targetEntryId)

    // R12 P1-7: localizable relations sync from entry data on save.
    if (!entryId || field.localizable) return

    try {
      await unlinkExistingRelations(entryId)
      await linkRelation(entryId, targetEntryId, 0)
      toast.success('Relation updated')
    } catch (error) {
      logger.error('Failed to replace relation:', error)
      setLocalEntryIds(prevIds)
      onChange(prevValue)
      toast.error(
        'Relation change was not saved. Some links may have changed on the server; the list shows the saved state.'
      )
    }
  }

  const selectManyToOne = async (targetEntryId: string) => {
    if (localEntryIds.includes(targetEntryId)) {
      toast.info('Entry already linked')
      return
    }

    // R7 P1 (MAIN parity): roll back the optimistic addition on failure
    // instead of keeping a phantom id the server never stored.
    const prevIds = localEntryIds
    const prevValue = value
    const newIds = [...localEntryIds, targetEntryId]
    setLocalEntryIds(newIds)
    onChange(newIds)

    // R12 P1-7: localizable relations sync from entry data on save.
    if (!entryId || field.localizable) return

    try {
      await linkRelation(entryId, targetEntryId, localEntryIds.length)
      toast.success('Relation added')
    } catch (error) {
      logger.error('Failed to link relation:', error)
      setLocalEntryIds(prevIds)
      onChange(prevValue)
      toast.error('Failed to add relation')
    }
  }

  const handleSelect = async (targetEntryId: string) => {
    if (relationType === 'one-to-one') {
      await selectOneToOne(targetEntryId)
    } else {
      await selectManyToOne(targetEntryId)
    }
  }

  const handleUnlink = async (targetEntryId: string) => {
    const prevIds = localEntryIds
    const prevValue = value
    const newIds = localEntryIds.filter((id) => id !== targetEntryId)
    setLocalEntryIds(newIds)
    onChange(relationType === 'one-to-one' ? '' : newIds)

    if (entryId && !field.localizable) {
      try {
        await unlinkRelation(entryId, targetEntryId)
        toast.success('Relation removed')
      } catch (error) {
        logger.error('Failed to unlink relation:', error)
        setLocalEntryIds(prevIds)
        onChange(prevValue)
        toast.error('Failed to remove relation')
      }
    }
  }

  const handleReorder = async (entryIds: string[]) => {
    // R12 P1-7: localizable relations sync from entry data on save — never
    // fire instant unlink/link for them (rows mirror the locale union).
    if (!entryId || field.localizable) {
      if (entryId) {
        setLocalEntryIds(entryIds)
        onChange(entryIds)
      }
      return
    }

    const prevIds = localEntryIds
    const prevValue = value
    setLocalEntryIds(entryIds)
    onChange(entryIds)

    try {
      await unlinkExistingRelations(entryId)

      for (let i = 0; i < entryIds.length; i++) {
        await linkRelation(entryId, entryIds[i], i)
      }
      toast.success('Order updated')
    } catch (error) {
      // R7 P1 (MAIN parity): a mid-loop failure can leave partial rows /
      // sortOrders on the server — restore the UI to the pre-edit state.
      logger.error('Failed to reorder relations:', error)
      setLocalEntryIds(prevIds)
      onChange(prevValue)
      toast.error(
        'Reorder was not saved. Some links may have changed on the server; the list shows the saved state.'
      )
    }
  }

  return (
    <div className='space-y-3'>
      <RelationPicker
        targetCollectionId={targetCollectionId}
        relationType={relationType}
        selectedEntryIds={localEntryIds}
        onSelect={handleSelect}
      />

      {entryId && !field.localizable ? (
        <RelatedEntriesDisplay
          relations={existingRelations}
          onUnlink={handleUnlink}
          onReorder={relationType !== 'one-to-one' ? handleReorder : undefined}
        />
      ) : (
        localEntryIds.length > 0 && (
          <div className='space-y-2'>
            {localEntryIds.map((entryId) => (
              <div
                key={entryId}
                className='flex items-center justify-between bg-muted/50 rounded-md px-3 py-2'
              >
                <span className='text-sm truncate'>{entryId}</span>
                <button
                  type='button'
                  onClick={() => handleUnlink(entryId)}
                  className='text-destructive hover:text-destructive/80 text-sm'
                >
                  Remove
                </button>
              </div>
            ))}
            <p className='text-xs text-muted-foreground'>
              Relations will be created after saving the entry.
            </p>
          </div>
        )
      )}
    </div>
  )
}
