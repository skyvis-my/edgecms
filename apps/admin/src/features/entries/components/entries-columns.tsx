import { entryLabel, entrySearchText, titleFieldFor, toDisplayString } from '@edgecms/schemas/editor'
import { Link } from '@tanstack/react-router'
import type { ColumnDef } from '@tanstack/react-table'
import { createSelectColumn, DataTableColumnHeader } from '@/components/data-table'
import { LongText } from '@/components/long-text'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { StatusBadge } from '@/features/scheduling/components/status-badge'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import type { Entry } from '../api/entries-api'
import { EntriesRowActions } from './entries-row-actions'

export function getEntriesColumns(
  collection: CollectionDefinition,
  tenantSlug: string,
  mobile = false,
): ColumnDef<Entry>[] {
  const entryPath = (entry: Entry) =>
    '/tenants/' + tenantSlug + '/collections/' + (collection.slug || entry.collectionId) + '/entries/' + entry.slug

  const collectionFields = collection.fields ?? []
  const primaryField = titleFieldFor(collectionFields) ?? collectionFields[0]
  const secondaryFields = collectionFields.filter(field => field !== primaryField)

  const titleLabel = (entry: Entry) => entryLabel(entry, primaryField)

  const baseColumns = [createSelectColumn<Entry>()]

  const titleColumn: ColumnDef<Entry> = {
    id: 'title',
    sortingFn: (a, b) => titleLabel(a.original).localeCompare(titleLabel(b.original)),
    accessorFn: (row) => entrySearchText(row, collectionFields),
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title={primaryField?.name === 'title' ? 'Title' : primaryField?.name ?? 'Entry'} />
    ),
    cell: ({ row }) => {
      const entry = row.original
      const label = titleLabel(entry)
      return (
        <div className='relative flex min-w-0 flex-col gap-1'>
          <Link
            to={entryPath(entry)}
            viewTransition={false}
            title={label}
            className='block truncate rounded-sm ps-3 max-md:after:absolute max-md:after:inset-0 max-md:line-clamp-2 max-md:ps-0 max-md:whitespace-normal max-md:wrap-anywhere max-md:text-base max-md:leading-5 font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring'
          >
            {label}
          </Link>
          {mobile && (
            <StatusBadge
              status={entry.status}
              scheduledDate={entry.publishAt}
              unpublishDate={entry.unpublishAt}
              className='flex-row flex-wrap items-center gap-x-2 whitespace-normal [&_[data-slot=badge]]:border-0 [&_[data-slot=badge]]:p-0'
            />
          )}
        </div>
      )
    },
    meta: {
      className: 'w-full max-w-0 ps-0.5 max-md:[&_button]:px-0',
    },
    enableHiding: false,
  }

  const fieldColumns: ColumnDef<Entry>[] = secondaryFields.slice(0, 2).map((field) => ({
    id: ['title', 'select', 'status', 'updatedAt', 'actions'].includes(field.name) ? 'field-' + field.name : field.name,
    accessorFn: (row) => toDisplayString(row.data?.[field.name]),
    header: ({ column }) => <DataTableColumnHeader column={column} title={field.name} />,
    cell: ({ row }) => {
      const value = row.original.data?.[field.name]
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
          <LongText className='max-w-36'>{displayValue}</LongText>
        </span>
      )
    },
  }))

  const metaColumns: ColumnDef<Entry>[] = [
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
      meta: {
        className: 'min-w-24 lg:min-w-40',
      },
    },
    {
      accessorKey: 'updatedAt',
      header: ({ column }) => <DataTableColumnHeader column={column} title='Updated' />,
      cell: ({ row }) => {
        const updatedAt = row.getValue('updatedAt') as string
        return (
          <div className='ps-3 text-nowrap' title={toBrowserDateTime(updatedAt) ?? undefined}>
            {toRelativeTime(updatedAt)}
          </div>
        )
      },
      meta: {
        className: 'min-w-28 text-muted-foreground lg:min-w-44',
      },
    },
  ]

  const actionsColumns: ColumnDef<Entry>[] = [{
    id: 'actions',
    cell: ({ row }) => <EntriesRowActions row={row} editEntryPath={entryPath(row.original)} />,
    enableHiding: false,
    meta: { className: 'sticky end-0 z-10 w-12 bg-background max-md:px-0' },
  }]

  return [...baseColumns, titleColumn, ...fieldColumns, ...metaColumns, ...actionsColumns]
}
