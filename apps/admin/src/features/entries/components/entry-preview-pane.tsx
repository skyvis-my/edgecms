import type { ComponentProps } from 'react'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { EntryPreviewPanel } from './entry-preview-panel'
import type { Entry } from '../api/entries-api'

type PreviewPanelProps = Omit<
  ComponentProps<typeof EntryPreviewPanel>,
  'slug' | 'status' | 'activeLocale' | 'collection' | 'entryData'
>

export function EntryPreviewPane({
  open,
  panelProps,
  watchedSlug,
  entry,
  status,
  activeLocale,
  collection,
  entryData,
}: {
  open: boolean
  panelProps: PreviewPanelProps
  watchedSlug?: string
  entry?: Entry
  status?: string
  activeLocale: string
  collection: CollectionDefinition
  entryData?: Record<string, unknown>
}) {
  if (!open) return null

  return (
    <div data-testid='live-preview-pane' className='sticky top-4 space-y-3'>
      <EntryPreviewPanel
        {...panelProps}
        slug={watchedSlug || entry?.slug || ''}
        status={status || 'draft'}
        activeLocale={activeLocale}
        collection={collection}
        entryData={entryData}
      />
    </div>
  )
}
