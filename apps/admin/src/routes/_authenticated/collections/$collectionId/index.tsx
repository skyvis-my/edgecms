import { createFileRoute } from '@tanstack/react-router'
import { CollectionEdit } from '@/features/collections/collection-edit'

export const Route = createFileRoute('/_authenticated/collections/$collectionId/')({
  component: CollectionEdit,
})
