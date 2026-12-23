import { Check, ChevronsUpDown } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useCollection } from '@/features/collections/api/collections-api'
import { QueryErrorState } from '@/components/query-error-state'
import { type Entry, useEntries, useEntriesByIds } from '../api/entries-api'
import type { RelationType } from '../api/relations-api'

type RelationPickerProps = {
  targetCollectionId: string
  relationType: RelationType
  selectedEntryIds: string[]
  onSelect: (entryId: string) => void
}

export function RelationPicker({
  targetCollectionId,
  relationType,
  selectedEntryIds,
  onSelect,
}: RelationPickerProps) {
  const [open, setOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  // R41 PE-89: debounce the server search (was one request per keystroke)
  // and page past the first 100 matches with an explicit Load more.
  const [debouncedQuery, setDebouncedQuery] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchQuery.trim()), 250)
    return () => clearTimeout(timer)
  }, [searchQuery])
  const [page, setPage] = useState(1)
  useEffect(() => {
    setPage(1)
  }, [debouncedQuery, targetCollectionId])

  const { data: targetCollection } = useCollection(targetCollectionId)

  const { data: entriesResponse, isLoading, isError, refetch } = useEntries({
    collectionId: targetCollectionId,
    // Scope to published targets: linking a draft created a relation
    // public populate can never surface.
    status: 'published',
    perPage: 100,
    page,
    q: debouncedQuery || undefined,
  })

  // Accumulate pages by content signature (render-phase derived state).
  const pageRows = entriesResponse?.data ?? []
  const pageSignature = `${page}|${pageRows.map((e) => e.id).join(',')}`
  const [accumulated, setAccumulated] = useState<{ sig: string; entries: Entry[] }>({
    sig: '',
    entries: [],
  })
  if (pageSignature !== accumulated.sig) {
    const seen = new Set(page === 1 ? [] : accumulated.entries.map((e) => e.id))
    setAccumulated({
      sig: pageSignature,
      entries:
        page === 1
          ? pageRows
          : [...accumulated.entries, ...pageRows.filter((e) => !seen.has(e.id))],
    })
  }
  const entries = accumulated.sig === pageSignature ? accumulated.entries : pageRows
  const hasMore = entriesResponse?.meta?.pagination?.hasMore ?? false

  // Selected entries outside the fetched page still need labels (was: raw UUID).
  const { data: selectedEntries = [] } = useEntriesByIds(selectedEntryIds)


  const handleSelect = (entryId: string) => {
    onSelect(entryId)
    if (relationType === 'one-to-one') {
      setOpen(false)
    }
  }

  const getEntryDisplayText = (entryId: string) => {
    const entry =
      entries.find((e) => e.id === entryId) ?? selectedEntries.find((e) => e.id === entryId)
    if (!entry) return entryId

    const textField = Object.values(entry.data).find((val) => typeof val === 'string')
    if (textField && typeof textField === 'string') {
      return textField.length > 50 ? `${textField.slice(0, 50)}...` : textField
    }

    return entry.slug
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          role='combobox'
          aria-expanded={open}
          className='w-full justify-between'
        >
          {selectedEntryIds.length > 0 && relationType === 'one-to-one'
            ? getEntryDisplayText(selectedEntryIds[0])
            : relationType === 'one-to-one'
              ? 'Select entry...'
              : `Select from ${targetCollection?.name || 'collection'}...`}
          <ChevronsUpDown className='ml-2 h-4 w-4 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[400px] p-0' align='start'>
        <Command shouldFilter={false}>
          <CommandInput
            placeholder='Search entries...'
            value={searchQuery}
            onValueChange={setSearchQuery}
          />
          <CommandList>
            {/* R5 P2 #55 (MAIN parity): a failed fetch must not render as
                an empty result set. */}
            {isError ? (
              <QueryErrorState message='Could not load entries for this collection.' onRetry={() => void refetch()} />
            ) : (
              <CommandEmpty>{isLoading ? 'Loading entries...' : 'No entries found.'}</CommandEmpty>
            )}
            <CommandGroup>
              <ScrollArea className='h-[300px]'>
                {entries.map((entry) => {
                  const isSelected = selectedEntryIds.includes(entry.id)
                  const displayText = getEntryDisplayText(entry.id)

                  return (
                    <CommandItem
                      key={entry.id}
                      value={entry.id}
                      onSelect={() => handleSelect(entry.id)}
                      className='flex items-center justify-between'
                    >
                      <div className='flex items-center gap-2 flex-1 min-w-0'>
                        <Check
                          className={`h-4 w-4 shrink-0 ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                        />
                        <div className='flex flex-col flex-1 min-w-0'>
                          <span className='truncate'>{displayText}</span>
                          <span className='text-xs text-muted-foreground truncate'>
                            {entry.slug}
                          </span>
                        </div>
                      </div>
                      <Badge variant='outline' className='ml-2 shrink-0'>
                        {entry.status}
                      </Badge>
                    </CommandItem>
                  )
                })}
              </ScrollArea>
            </CommandGroup>
            {hasMore && (
              <div className='p-2'>
                <Button
                  type='button'
                  variant='outline'
                  className='w-full'
                  onClick={() => setPage((p) => p + 1)}
                  disabled={isLoading}
                >
                  {isLoading ? 'Loading...' : 'Load more'}
                </Button>
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
