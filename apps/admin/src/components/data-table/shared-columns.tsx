import type { ColumnDef } from '@tanstack/react-table'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import { cn } from '@/lib/utils'
import { DataTableColumnHeader } from './column-header'

export const stickyColumnMeta = {
  className: cn(
    'drop-shadow-[0_1px_2px_rgb(0_0_0_/_0.1)] dark:drop-shadow-[0_1px_2px_rgb(255_255_255_/_0.1)]',
    'ps-0.5 max-md:sticky start-6 @4xl/content:table-cell @4xl/content:drop-shadow-none'
  ),
}

export function createSlugColumn<T>(): ColumnDef<T> {
  return {
    accessorKey: 'slug',
    header: ({ column }) => <DataTableColumnHeader column={column} title='Slug' />,
    cell: ({ row }) => (
      <div className='w-fit ps-2 text-nowrap text-muted-foreground'>{row.getValue('slug')}</div>
    ),
  }
}

export function createRelativeTimeColumn<T>(
  accessorKey: string,
  title: string
): ColumnDef<T> {
  return {
    accessorKey,
    header: ({ column }) => <DataTableColumnHeader column={column} title={title} />,
    cell: ({ row }) => {
      const value = row.getValue(accessorKey) as string
      return (
        <div className='text-nowrap' title={toBrowserDateTime(value) ?? undefined}>
          {toRelativeTime(value)}
        </div>
      )
    },
  }
}
