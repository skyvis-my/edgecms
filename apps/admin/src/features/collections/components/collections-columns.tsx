import type { ColumnDef } from '@tanstack/react-table'
import {
  createRelativeTimeColumn,
  createSelectColumn,
  createSlugColumn,
  DataTableColumnHeader,
  stickyColumnMeta,
} from '@/components/data-table'
import { LongText } from '@/components/long-text'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { CollectionDefinition } from '../api/collections-api'
import { CollectionsRowActions } from './collections-row-actions'

export const collectionsColumns: ColumnDef<CollectionDefinition>[] = [
  createSelectColumn<CollectionDefinition>(),
  {
    accessorKey: 'name',
    header: ({ column }) => <DataTableColumnHeader column={column} title='Name' />,
    cell: ({ row }) => (
      <LongText className='max-w-36 ps-3 font-medium'>{row.getValue('name')}</LongText>
    ),
    meta: stickyColumnMeta,
    enableHiding: false,
  },
  createSlugColumn<CollectionDefinition>(),
  {
    id: 'singleton',
    accessorFn: (collection) => String(Boolean(collection.singleton)),
    filterFn: (row, id, selected: string[]) => selected.includes(row.getValue<string>(id)),
    header: ({ column }) => <DataTableColumnHeader column={column} title='Type' />,
    cell: ({ row }) => {
      const singleton = row.original.singleton
      return (
        <Badge
          variant='outline'
          className={cn(
            singleton ? 'border-blue-500 text-blue-600' : 'border-green-500 text-green-600'
          )}
        >
          {singleton ? 'Singleton' : 'Collection'}
        </Badge>
      )
    },
    enableSorting: false,
  },
  {
    id: 'fieldsCount',
    header: ({ column }) => <DataTableColumnHeader column={column} title='Fields' />,
    cell: ({ row }) => {
      const fields = row.original.fields
      return <div className='text-center'>{fields.length}</div>
    },
    enableSorting: false,
  },
  createRelativeTimeColumn<CollectionDefinition>('createdAt', 'Created'),
  {
    id: 'actions',
    cell: CollectionsRowActions,
  },
]
