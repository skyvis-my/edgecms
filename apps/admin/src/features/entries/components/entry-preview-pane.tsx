import type { ComponentProps } from 'react'
import { useWatch, type Control } from 'react-hook-form'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { EntryPreviewPanel } from './entry-preview-panel'
import type { EntryFormValues } from './entry-form-schema'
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
  control,
  activeLocale,
  collection,
}: {
  open: boolean
  panelProps: PreviewPanelProps
  watchedSlug?: string
  entry?: Entry
  control: Control<EntryFormValues>
  activeLocale: string
  collection: CollectionDefinition
}) {
  // Own the data/status watches (W4-05R parity): this subtree re-renders per
  // keystroke instead of the whole EntryForm. Hooks run unconditionally;
  // the pane body still renders nothing while closed.
  const entryData = useWatch({ control, name: 'data' }) as Record<string, unknown> | undefined
  const status = useWatch({ control, name: 'status' })
  if (!open) return null

  return (
    <div data-testid='live-preview-pane' className='sticky top-20 space-y-3'>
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
