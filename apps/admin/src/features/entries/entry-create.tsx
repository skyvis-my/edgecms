import { useNavigate, useParams } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { EntryPage } from './components/entry-page'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import { EntryForm } from './components/entry-form'

export function EntryCreate() {
  const { tenantSlug, collectionId } = useParams({
    from: '/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/create',
  })

  const navigate = useNavigate()
  const { data: collection, isLoading, error } = useCollectionByIdentifier(collectionId)
  const entriesPath = `/tenants/${tenantSlug}/collections/${collection?.slug ?? collectionId}/entries`

  return (
    <EntryPage mode='create' entriesPath={entriesPath} collectionName={collection?.name} loading={isLoading}>
      {error && (
        <div className='rounded-md border border-destructive/40 bg-destructive/10 p-4 text-destructive'>
          <p>Failed to load collection. Please try again.</p>
          <Button variant='outline' size='sm' className='mt-3' onClick={() => window.location.reload()}>
            Retry
          </Button>
        </div>
      )}
      {collection && (
        <EntryForm
          key={JSON.stringify([tenantSlug, collection.id])}
          collection={collection}
          mode='create'
          onSaved={(entryId) => void navigate({
            to: '/tenants/$tenantSlug/collections/$collectionId/entries/$entryId',
            params: { tenantSlug, collectionId: collection.slug, entryId },
            replace: true,
          })}
        />
      )}
    </EntryPage>
  )
}
