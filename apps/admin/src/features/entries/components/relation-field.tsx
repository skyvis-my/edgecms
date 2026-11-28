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

  const handleSelect = async (targetEntryId: string) => {
    if (relationType === 'one-to-one') {
      const newIds = [targetEntryId]
      setLocalEntryIds(newIds)
      onChange(targetEntryId)

      if (entryId) {
        for (const relation of existingRelations) {
          await unlinkMutation.mutateAsync({
            sourceEntryId: entryId,
            targetEntryId: relation.targetEntryId,
            fieldName: field.name,
          })
        }
        try {
          await linkMutation.mutateAsync({
            sourceEntryId: entryId,
            targetEntryId,
            sourceCollectionId,
            targetCollectionId,
            relationType,
            fieldName: field.name,
            sortOrder: 0,
          })
          toast.success('Relation updated')
        } catch (error) {
          logger.error('Failed to link relation:', error)
          toast.error('Failed to update relation')
        }
      }
    } else {
      if (localEntryIds.includes(targetEntryId)) {
        toast.info('Entry already linked')
        return
      }

      const newIds = [...localEntryIds, targetEntryId]
      setLocalEntryIds(newIds)
      onChange(newIds)

      if (entryId) {
        try {
          await linkMutation.mutateAsync({
            sourceEntryId: entryId,
            targetEntryId,
            sourceCollectionId,
            targetCollectionId,
            relationType,
            fieldName: field.name,
            sortOrder: localEntryIds.length,
          })
          toast.success('Relation added')
        } catch (error) {
          logger.error('Failed to link relation:', error)
          toast.error('Failed to add relation')
        }
      }
    }
  }

  const handleUnlink = async (targetEntryId: string) => {
    const newIds = localEntryIds.filter((id) => id !== targetEntryId)
    setLocalEntryIds(newIds)
    onChange(relationType === 'one-to-one' ? '' : newIds)

    if (entryId) {
      try {
        await unlinkMutation.mutateAsync({
          sourceEntryId: entryId,
          targetEntryId,
          fieldName: field.name,
        })
        toast.success('Relation removed')
      } catch (error) {
        logger.error('Failed to unlink relation:', error)
        toast.error('Failed to remove relation')
      }
    }
  }

  const handleReorder = async (entryIds: string[]) => {
    if (!entryId) return

    setLocalEntryIds(entryIds)
    onChange(entryIds)

    try {
      for (const relation of existingRelations) {
        await unlinkMutation.mutateAsync({
          sourceEntryId: entryId,
          targetEntryId: relation.targetEntryId,
          fieldName: field.name,
        })
      }

      for (let i = 0; i < entryIds.length; i++) {
        await linkMutation.mutateAsync({
          sourceEntryId: entryId,
          targetEntryId: entryIds[i],
          sourceCollectionId,
          targetCollectionId,
          relationType,
          fieldName: field.name,
          sortOrder: i,
        })
      }
      toast.success('Order updated')
    } catch (error) {
      logger.error('Failed to reorder relations:', error)
      toast.error('Failed to update order')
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

      {entryId ? (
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
