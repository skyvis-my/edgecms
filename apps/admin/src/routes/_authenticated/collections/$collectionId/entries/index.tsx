import { createFileRoute } from '@tanstack/react-router'
import { Entries } from '@/features/entries'

export const Route = createFileRoute('/_authenticated/collections/$collectionId/entries/')({
  component: Entries,
})
