import { type Header, type Row, type Table, flexRender } from '@tanstack/react-table'
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

const cellStateClassName =
  'bg-background group-hover/row:bg-muted group-data-[state=selected]/row:bg-muted'

type DataTableHeadCellProps<TData, TValue> = {
  header: Header<TData, TValue>
  withAriaSort?: boolean
}

function ariaSortFor<TData, TValue>(header: Header<TData, TValue>) {
  if (!header.column.getCanSort()) return undefined
  if (header.column.getIsSorted() === 'asc') return 'ascending'
  if (header.column.getIsSorted() === 'desc') return 'descending'
  return 'none'
}

function DataTableHeadCell<TData, TValue>({
  header,
  withAriaSort = false,
}: DataTableHeadCellProps<TData, TValue>) {
  return (
    <TableHead
      colSpan={header.colSpan}
      aria-sort={withAriaSort ? ariaSortFor(header) : undefined}
      className={cn(
        cellStateClassName,
        header.column.columnDef.meta?.className,
        header.column.columnDef.meta?.thClassName
      )}
    >
      {header.isPlaceholder
        ? null
        : flexRender(header.column.columnDef.header, header.getContext())}
    </TableHead>
  )
}

type DataTableHeaderProps<TData> = {
  table: Table<TData>
  withAriaSort?: boolean
}

export function DataTableHeader<TData>({
  table,
  withAriaSort = false,
}: DataTableHeaderProps<TData>) {
  return (
    <TableHeader>
      {table.getHeaderGroups().map((headerGroup) => (
        <TableRow key={headerGroup.id} className='group/row'>
          {headerGroup.headers.map((header) => (
            <DataTableHeadCell
              key={header.id}
              header={header}
              withAriaSort={withAriaSort}
            />
          ))}
        </TableRow>
      ))}
    </TableHeader>
  )
}

type DataTableRowsProps<TData> = {
  rows: Row<TData>[]
}

export function DataTableRows<TData>({ rows }: DataTableRowsProps<TData>) {
  return (
    <>
      {rows.map((row) => (
        <TableRow
          key={row.id}
          data-state={row.getIsSelected() && 'selected'}
          className='group/row'
        >
          {row.getVisibleCells().map((cell) => (
            <TableCell
              key={cell.id}
              className={cn(
                cellStateClassName,
                cell.column.columnDef.meta?.className,
                cell.column.columnDef.meta?.tdClassName
              )}
            >
              {flexRender(cell.column.columnDef.cell, cell.getContext())}
            </TableCell>
          ))}
        </TableRow>
      ))}
    </>
  )
}

const skeletonRowCount = 5

type DataTableSkeletonRowsProps = {
  columnCount: number
}

export function DataTableSkeletonRows({ columnCount }: DataTableSkeletonRowsProps) {
  return (
    <>
      {Array.from({ length: skeletonRowCount }).map((_, rowIndex) => (
        <TableRow key={`skeleton-${rowIndex}`}>
          {Array.from({ length: columnCount }).map((_, colIndex) => (
            <TableCell key={`skeleton-${rowIndex}-${colIndex}`}>
              <Skeleton className='h-4 w-full' />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </>
  )
}

type DataTableSpacerRowProps = {
  columnCount: number
  height: number
}

function DataTableSpacerRow({ columnCount, height }: DataTableSpacerRowProps) {
  return (
    <TableRow>
      <TableCell colSpan={columnCount} style={{ height: `${height}px` }} />
    </TableRow>
  )
}

type DataTableEmptyRowProps = {
  columnCount: number
  message: string
}

export function DataTableEmptyRow({ columnCount, message }: DataTableEmptyRowProps) {
  return (
    <TableRow>
      <TableCell colSpan={columnCount} className='h-24 text-center'>
        <div className='space-y-2'>
          <p>{message}</p>
        </div>
      </TableCell>
    </TableRow>
  )
}

type DataTableVirtualRowsProps<TData> = {
  rows: Row<TData>[]
  columnCount: number
  topPadding: number
  bottomPadding: number
  hasTopSpacer: boolean
  hasBottomSpacer: boolean
}

export function DataTableVirtualRows<TData>({
  rows,
  columnCount,
  topPadding,
  bottomPadding,
  hasTopSpacer,
  hasBottomSpacer,
}: DataTableVirtualRowsProps<TData>) {
  return (
    <>
      {hasTopSpacer ? (
        <DataTableSpacerRow columnCount={columnCount} height={topPadding} />
      ) : null}
      <DataTableRows rows={rows} />
      {hasBottomSpacer ? (
        <DataTableSpacerRow columnCount={columnCount} height={bottomPadding} />
      ) : null}
    </>
  )
}
