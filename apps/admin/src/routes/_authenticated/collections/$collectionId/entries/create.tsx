import { createFileRoute } from '@tanstack/react-router'
import { EntryCreate } from '@/features/entries/entry-create'

export const Route = createFileRoute('/_authenticated/collections/$collectionId/entries/create')({
  component: EntryCreate,
})
