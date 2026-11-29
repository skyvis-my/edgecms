import type { ColumnDef } from '@tanstack/react-table'
import {
  createRelativeTimeColumn,
  createSelectColumn,
  createSlugColumn,
  DataTableColumnHeader,
  stickyColumnMeta,
} from '@/components/data-table'
import { LongText } from '@/components/long-text'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import { cn } from '@/lib/utils'
import { StatusBadge } from '@/features/scheduling/components/status-badge'
import type { Entry } from '../api/entries-api'
import { EntriesRowActions } from './entries-row-actions'



function toDisplayString(value: unknown): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(toDisplayString).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .map(toDisplayString)
      .filter(Boolean)
      .join(' ')
  }
  return String(value)
}

export function getEntriesColumns(collection: CollectionDefinition): ColumnDef<Entry>[] {
  const collectionFields = collection.fields ?? []
  const baseColumns: ColumnDef<Entry>[] = [createSelectColumn<Entry>()]

  const fieldsToShow = collectionFields.slice(0, 3)

  const fieldColumns: ColumnDef<Entry>[] = fieldsToShow.map((field, index) => ({
    id: field.name,
    accessorFn: (row) => toDisplayString(row.data[field.name]),
    header: ({ column }) => <DataTableColumnHeader column={column} title={field.name} />,
    cell: ({ row }) => {
      const value = row.original.data[field.name]
      let displayValue = ''
      let isoTitle: string | undefined

      if (value == null) {
        displayValue = '-'
      } else {
        switch (field.type) {
          case 'boolean':
            displayValue = value ? 'Yes' : 'No'
            break
          case 'date':
            displayValue = toRelativeTime(value as string)
            isoTitle = toBrowserDateTime(value as string) ?? undefined
            break
          case 'json':
            displayValue = `${JSON.stringify(value).slice(0, 50)}...`
            break
          default:
            displayValue = toDisplayString(value).slice(0, 100)
        }
      }

      return (
        <span title={isoTitle}>
          <LongText className={cn('max-w-36', index === 0 ? 'ps-3 font-medium' : '')}>
            {displayValue}
          </LongText>
        </span>
      )
    },
    meta: index === 0 ? stickyColumnMeta : undefined,
    enableHiding: index !== 0,
  }))

  const metaColumns: ColumnDef<Entry>[] = [
    {
      id: 'details',
      accessorFn: (row) => {
        const detailsPreview = fieldsToShow
          .map((field) => toDisplayString(row.data[field.name]))
          .filter(Boolean)
          .join(' ')
        return `${row.slug} ${row.status} ${detailsPreview}`
      },
      header: ({ column }) => <DataTableColumnHeader column={column} title='Entry' />,
      cell: ({ row }) => {
        const entry = row.original
        const detailsPreview = fieldsToShow
          .map((field) => {
            const value = toDisplayString(entry.data[field.name]).trim()
            return value ? `${field.name}: ${value}` : ''
          })
          .filter(Boolean)
          .join(' • ')

        return (
          <div className='min-w-72 space-y-1 py-1'>
            <div className='font-medium'>{entry.slug}</div>
            <div className='flex flex-wrap items-center gap-2 text-xs text-muted-foreground'>
              <span>Version {entry.version}</span>
              <span title={toBrowserDateTime(entry.updatedAt) ?? undefined}>
                Updated {toRelativeTime(entry.updatedAt)}
              </span>
            </div>
            {detailsPreview ? (
              <p className='line-clamp-2 text-xs text-muted-foreground'>{detailsPreview}</p>
            ) : null}
          </div>
        )
      },
      enableSorting: false,
    },
    createSlugColumn<Entry>(),
    {
      accessorKey: 'status',
      header: ({ column }) => <DataTableColumnHeader column={column} title='Status' />,
      cell: ({ row }) => {
        const entry = row.original
        return (
          <StatusBadge
            status={entry.status}
            scheduledDate={entry.publishAt}
            unpublishDate={entry.unpublishAt}
          />
        )
      },
      enableSorting: false,
    },
    createRelativeTimeColumn<Entry>('updatedAt', 'Updated'),
    {
      id: 'actions',
      cell: EntriesRowActions,
      enableHiding: false,
    },
  ]

  return [...baseColumns, ...fieldColumns, ...metaColumns]
}
