import { createFileRoute } from '@tanstack/react-router'
import { EntryEdit } from '@/features/entries/entry-edit'

export const Route = createFileRoute('/_authenticated/collections/$collectionId/entries/$entryId/')(
  {
    component: EntryEdit,
  }
)
