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

/**
 * Relation field component combining picker and display
 */
export function RelationField({
  field,
  entryId,
  sourceCollectionId,
  value,
  onChange,
}: RelationFieldProps) {
  // Extract targetCollectionId and relationType from field.options
  const targetCollectionId = field.options?.targetCollectionId as string | undefined
  const relationType = (field.options?.relationType as RelationType) || 'one-to-many'

  // State for locally tracking relations before entry is saved
  const [localEntryIds, setLocalEntryIds] = useState<string[]>(() => {
    if (!value) return []
    return Array.isArray(value) ? value : [value]
  })

  // Fetch existing relations if editing an existing entry
  const { data: existingRelations = [] } = useEntryRelations(
    entryId || '',
    entryId ? field.name : undefined
  )

  // Mutations
  const linkMutation = useLinkRelation()
  const unlinkMutation = useUnlinkRelation()

  // Sync local state with form value on mount/change
  useEffect(() => {
    if (value !== undefined) {
      const ids = Array.isArray(value) ? value : value ? [value] : []
      setLocalEntryIds(ids)
    }
  }, [value])

  // Validate field configuration
  if (!targetCollectionId) {
    return (
      <Alert variant='destructive'>
        <AlertDescription>
          Relation field "{field.name}" is missing targetCollectionId in options.
        </AlertDescription>
      </Alert>
    )
  }

  // Handle selecting an entry
  const handleSelect = async (targetEntryId: string) => {
    // Snapshot the pre-edit state so any server failure can be rolled back.
    const prevIds = localEntryIds
    const prevValue = value

    // For one-to-one, replace the current selection
    if (relationType === 'one-to-one') {
      const newIds = [targetEntryId]
      setLocalEntryIds(newIds)
      onChange(targetEntryId)

      // If editing existing entry, update the relation
      if (entryId) {
        try {
          // Unlink existing relations first. This loop used to sit OUTSIDE the
          // try: a failing unlink threw out of handleSelect, the new link never
          // ran, and the UI kept showing the never-applied replacement.
          for (const relation of existingRelations) {
            await unlinkMutation.mutateAsync({
              sourceEntryId: entryId,
              targetEntryId: relation.targetEntryId,
              fieldName: field.name,
            })
          }
          // Link new relation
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
          logger.error('Failed to replace relation:', error)
          // Roll back the optimistic selection to the pre-edit value; the
          // per-mutation invalidations reconcile the displayed rows with the
          // server, which may hold a partial state after a mid-loop failure.
          setLocalEntryIds(prevIds)
          onChange(prevValue)
          toast.error(
            'Relation change was not saved. Some links may have changed on the server; the list shows the saved state.'
          )
        }
      }
    } else {
      // For one-to-many / many-to-many, add to the list if not already present
      if (localEntryIds.includes(targetEntryId)) {
        toast.info('Entry already linked')
        return
      }

      const newIds = [...localEntryIds, targetEntryId]
      setLocalEntryIds(newIds)
      onChange(newIds)

      // If editing existing entry, create the relation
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
          setLocalEntryIds(prevIds)
          onChange(prevValue)
          toast.error('Relation was not added. Showing the saved relations.')
        }
      }
    }
  }

  // Handle unlinking an entry
  const handleUnlink = async (targetEntryId: string) => {
    const prevIds = localEntryIds
    const prevValue = value

    const newIds = localEntryIds.filter((id) => id !== targetEntryId)
    setLocalEntryIds(newIds)
    onChange(relationType === 'one-to-one' ? '' : newIds)

    // If editing existing entry, remove the relation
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
        // The unlink never applied server-side: restore the optimistic removal.
        setLocalEntryIds(prevIds)
        onChange(prevValue)
        toast.error('Relation was not removed. Showing the saved relations.')
      }
    }
  }

  // Handle reordering (for existing entries with saved relations)
  const handleReorder = async (entryIds: string[]) => {
    if (!entryId) return

    const prevIds = localEntryIds
    const prevValue = value

    setLocalEntryIds(entryIds)
    onChange(entryIds)

    // Run each write with its own error capture so a mid-loop failure can be
    // reported per-relation instead of leaving the UI claiming an order that
    // the server never received.
    const failures: string[] = []

    // Unlink all existing relations
    for (const relation of existingRelations) {
      try {
        await unlinkMutation.mutateAsync({
          sourceEntryId: entryId,
          targetEntryId: relation.targetEntryId,
          fieldName: field.name,
        })
      } catch (error) {
        logger.error('Failed to unlink relation for reorder:', error)
        failures.push(`unlink ${relation.targetEntryId}`)
      }
    }

    // Only relink when every unlink landed; relinking over unremoved rows
    // would duplicate relations.
    if (failures.length === 0) {
      // Re-link with new sort order
      for (let i = 0; i < entryIds.length; i++) {
        try {
          await linkMutation.mutateAsync({
            sourceEntryId: entryId,
            targetEntryId: entryIds[i],
            sourceCollectionId,
            targetCollectionId,
            relationType,
            fieldName: field.name,
            sortOrder: i,
          })
        } catch (error) {
          logger.error('Failed to link relation for reorder:', error)
          failures.push(`link ${entryIds[i]}`)
        }
      }
    }

    if (failures.length > 0) {
      // Partial failure: roll the form value back to the pre-reorder list and
      // tell the user exactly which steps failed. The invalidations issued by
      // the successful sub-mutations reconcile the displayed rows with the
      // server's actual (possibly reduced) relation set.
      setLocalEntryIds(prevIds)
      onChange(prevValue)
      toast.error(
        `Relation reorder was not saved (${failures.length} step(s) failed: ${failures.join(
          ', '
        )}). The list shows the saved state.`
      )
    } else {
      toast.success('Order updated')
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
        // For existing entries, show saved relations
        <RelatedEntriesDisplay
          relations={existingRelations}
          onUnlink={handleUnlink}
          onReorder={relationType !== 'one-to-one' ? handleReorder : undefined}
        />
      ) : (
        // For new entries, show local state as simple list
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
