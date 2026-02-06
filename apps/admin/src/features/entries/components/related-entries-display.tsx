import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useCollection } from '@/features/collections/api/collections-api'
import { useEntry } from '../api/entries-api'
import type { Relation } from '../api/relations-api'

type RelatedEntriesDisplayProps = {
  relations: Relation[]
  onUnlink: (targetEntryId: string) => void
  onReorder?: (entryIds: string[]) => void
}

/**
 * Component for a single related entry chip
 */
function RelatedEntryChip({
  relation,
  onUnlink,
  onMoveUp,
  onMoveDown,
  canMoveUp,
  canMoveDown,
  showReorder,
}: {
  relation: Relation
  onUnlink: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  canMoveUp: boolean
  canMoveDown: boolean
  showReorder: boolean
}) {
  const { data: entry } = useEntry(relation.targetEntryId)
  const { data: collection } = useCollection(relation.targetCollectionId)

  // Get display text for the entry
  const displayText = entry
    ? (() => {
        // Try to find a text field to display
        const textField = Object.values(entry.data).find((val) => typeof val === 'string')
        if (textField && typeof textField === 'string') {
          return textField.length > 40 ? `${textField.slice(0, 40)}...` : textField
        }
        return entry.slug
      })()
    : relation.targetEntryId

  return (
    <div className='flex items-center gap-2 bg-muted/50 rounded-md px-3 py-2'>
      <div className='flex-1 min-w-0 flex items-center gap-2'>
        <span className='truncate text-sm'>{displayText}</span>
        {collection && (
          <Badge variant='secondary' className='shrink-0 text-xs'>
            {collection.name}
          </Badge>
        )}
      </div>

      <div className='flex items-center gap-1 shrink-0'>
        {showReorder && (
          <>
            <Button
              type='button'
              size='icon'
              variant='ghost'
              className='h-6 w-6'
              onClick={onMoveUp}
              disabled={!canMoveUp}
              title='Move up'
            >
              <ArrowUp className='h-3 w-3' />
            </Button>
            <Button
              type='button'
              size='icon'
              variant='ghost'
              className='h-6 w-6'
              onClick={onMoveDown}
              disabled={!canMoveDown}
              title='Move down'
            >
              <ArrowDown className='h-3 w-3' />
            </Button>
          </>
        )}
        <Button
          type='button'
          size='icon'
          variant='ghost'
          className='h-6 w-6 text-destructive hover:text-destructive'
          onClick={onUnlink}
          title='Remove relation'
        >
          <X className='h-3 w-3' />
        </Button>
      </div>
    </div>
  )
}

/**
 * Display component for currently linked entries
 */
export function RelatedEntriesDisplay({
  relations,
  onUnlink,
  onReorder,
}: RelatedEntriesDisplayProps) {
  // Sort relations by sortOrder
  const sortedRelations = [...relations].sort((a, b) => a.sortOrder - b.sortOrder)

  const handleMoveUp = (index: number) => {
    if (index === 0 || !onReorder) return
    const newOrder = [...sortedRelations]
    ;[newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]]
    onReorder(newOrder.map((r) => r.targetEntryId))
  }

  const handleMoveDown = (index: number) => {
    if (index === sortedRelations.length - 1 || !onReorder) return
    const newOrder = [...sortedRelations]
    ;[newOrder[index], newOrder[index + 1]] = [newOrder[index + 1], newOrder[index]]
    onReorder(newOrder.map((r) => r.targetEntryId))
  }

  if (relations.length === 0) {
    return (
      <div className='text-sm text-muted-foreground py-4 text-center border border-dashed rounded-md'>
        No related entries
      </div>
    )
  }

  const showReorder = !!onReorder && relations.length > 1

  return (
    <div className='space-y-2'>
      {sortedRelations.map((relation, index) => (
        <RelatedEntryChip
          key={relation.id}
          relation={relation}
          onUnlink={() => onUnlink(relation.targetEntryId)}
          onMoveUp={() => handleMoveUp(index)}
          onMoveDown={() => handleMoveDown(index)}
          canMoveUp={index > 0}
          canMoveDown={index < sortedRelations.length - 1}
          showReorder={showReorder}
        />
      ))}
    </div>
  )
}
