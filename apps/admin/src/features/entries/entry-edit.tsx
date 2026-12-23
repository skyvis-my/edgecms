import { useParams } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { EntryPage } from './components/entry-page'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import { useEntryByIdentifier } from './api/entries-api'
import { EntryForm } from './components/entry-form'

export function EntryEdit() {
  const { tenantSlug, collectionId, entryId } = useParams({
    from: '/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/$entryId/',
  })

  const {
    data: collection,
    isLoading: isLoadingCollection,
    error: collectionError,
  } = useCollectionByIdentifier(collectionId)
  const {
    data: entry,
    isLoading: isLoadingEntry,
    error: entryError,
  } = useEntryByIdentifier(entryId, {
    collectionId,
    enabled: !!collectionId,
    preferCollectionLookup: true,
  })

  const isLoading = isLoadingCollection || isLoadingEntry
  const error = collectionError || entryError
  const entriesPath = `/tenants/${tenantSlug}/collections/${collection?.slug ?? collectionId}/entries`

  return (
    <EntryPage mode='edit' entriesPath={entriesPath} collectionName={collection?.name} loading={isLoading}>
      {error && (
        <div className='rounded-md border border-destructive/40 bg-destructive/10 p-4 text-destructive'>
          <p>Failed to load data. Please try again.</p>
          <Button variant='outline' size='sm' className='mt-3' onClick={() => window.location.reload()}>
            Retry
          </Button>
        </div>
      )}
      {collection && entry && <EntryForm key={JSON.stringify([tenantSlug, entry.id])} collection={collection} entry={entry} mode='edit' />}
    </EntryPage>
  )
}
