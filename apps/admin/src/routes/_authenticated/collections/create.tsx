import { createFileRoute } from '@tanstack/react-router'
import { CollectionCreate } from '@/features/collections/collection-create'

export const Route = createFileRoute('/_authenticated/collections/create')({
  component: CollectionCreate,
})
