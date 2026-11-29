import {
  type ColumnDef,
  type ColumnFiltersState,
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type OnChangeFn,
  type PaginationState,
  type Row,
  type RowSelectionState,
  type SortingState,
  type Table as TanStackTable,
  useReactTable,
  type VisibilityState,
} from '@tanstack/react-table'
import { type CSSProperties, type RefObject, type UIEvent, useRef, useState } from 'react'
import { Table, TableBody } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { DataTablePagination } from './pagination'
import {
  DataTableEmptyRow,
  DataTableHeader,
  DataTableSkeletonRows,
  DataTableVirtualRows,
} from './table-sections'
import { DataTableToolbar, type DataTableToolbarProps } from './toolbar'

type DataTableProps<TData, TValue> = {
  data: TData[]
  columns: ColumnDef<TData, TValue>[]
  emptyMessage: string
  className?: string
  paginationClassName?: string
  enableRowSelection?: boolean
  toolbar?: Omit<DataTableToolbarProps<TData>, 'table'>
  renderAfterPagination?: (table: TanStackTable<TData>) => React.ReactNode
  getRowId?: (originalRow: TData, index: number, parent?: Row<TData>) => string
  manualPagination?: boolean
  manualFiltering?: boolean
  manualSorting?: boolean
  pageCount?: number
  rowCount?: number
  isLoading?: boolean
  state?: {
    rowSelection?: RowSelectionState
    columnVisibility?: VisibilityState
    sorting?: SortingState
    columnFilters?: ColumnFiltersState
    globalFilter?: string
    pagination?: PaginationState
  }
  onRowSelectionChange?: OnChangeFn<RowSelectionState>
  onColumnVisibilityChange?: OnChangeFn<VisibilityState>
  onSortingChange?: OnChangeFn<SortingState>
  onColumnFiltersChange?: OnChangeFn<ColumnFiltersState>
  onGlobalFilterChange?: OnChangeFn<string>
  onPaginationChange?: OnChangeFn<PaginationState>
  enableVirtualization?: boolean
  virtualizationThreshold?: number
  virtualizationEstimateSize?: number
  virtualizationMaxHeight?: number
}

type ControlledTableProps = Pick<
  DataTableProps<unknown, unknown>,
  | 'state'
  | 'onRowSelectionChange'
  | 'onColumnVisibilityChange'
  | 'onSortingChange'
  | 'onColumnFiltersChange'
  | 'onGlobalFilterChange'
  | 'onPaginationChange'
>

type ResolvedTableState = {
  rowSelection: RowSelectionState
  columnVisibility: VisibilityState
  sorting: SortingState
  columnFilters: ColumnFiltersState
  globalFilter: string
  pagination: PaginationState
}

type ResolvedTableHandlers = {
  onRowSelectionChange: OnChangeFn<RowSelectionState>
  onColumnVisibilityChange: OnChangeFn<VisibilityState>
  onSortingChange: OnChangeFn<SortingState>
  onColumnFiltersChange: OnChangeFn<ColumnFiltersState>
  onGlobalFilterChange: OnChangeFn<string>
  onPaginationChange: OnChangeFn<PaginationState>
}

function useInternalTableState(): ResolvedTableState & ResolvedTableHandlers {
  const [rowSelection, onRowSelectionChange] = useState<RowSelectionState>({})
  const [columnVisibility, onColumnVisibilityChange] = useState<VisibilityState>({})
  const [sorting, onSortingChange] = useState<SortingState>([])
  const [columnFilters, onColumnFiltersChange] = useState<ColumnFiltersState>([])
  const [globalFilter, onGlobalFilterChange] = useState('')
  const [pagination, onPaginationChange] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  })

  return {
    rowSelection,
    columnVisibility,
    sorting,
    columnFilters,
    globalFilter,
    pagination,
    onRowSelectionChange,
    onColumnVisibilityChange,
    onSortingChange,
    onColumnFiltersChange,
    onGlobalFilterChange,
    onPaginationChange,
  }
}

function resolveTableState(
  controlled: ControlledTableProps,
  internal: ResolvedTableState
): ResolvedTableState {
  const state = controlled.state
  return {
    rowSelection: state?.rowSelection ?? internal.rowSelection,
    columnVisibility: state?.columnVisibility ?? internal.columnVisibility,
    sorting: state?.sorting ?? internal.sorting,
    columnFilters: state?.columnFilters ?? internal.columnFilters,
    globalFilter: state?.globalFilter ?? internal.globalFilter,
    pagination: state?.pagination ?? internal.pagination,
  }
}

function resolveTableHandlers(
  controlled: ControlledTableProps,
  internal: ResolvedTableHandlers
): ResolvedTableHandlers {
  return {
    onRowSelectionChange: controlled.onRowSelectionChange ?? internal.onRowSelectionChange,
    onColumnVisibilityChange:
      controlled.onColumnVisibilityChange ?? internal.onColumnVisibilityChange,
    onSortingChange: controlled.onSortingChange ?? internal.onSortingChange,
    onColumnFiltersChange: controlled.onColumnFiltersChange ?? internal.onColumnFiltersChange,
    onGlobalFilterChange: controlled.onGlobalFilterChange ?? internal.onGlobalFilterChange,
    onPaginationChange: controlled.onPaginationChange ?? internal.onPaginationChange,
  }
}

const virtualizationOverscan = 8

type VirtualRows<TData> = {
  containerRef: RefObject<HTMLDivElement | null>
  containerStyle?: CSSProperties
  onScroll?: (event: UIEvent<HTMLDivElement>) => void
  visibleRows: Row<TData>[]
  topPadding: number
  bottomPadding: number
  hasTopSpacer: boolean
  hasBottomSpacer: boolean
}

function useVirtualRows<TData>(
  rows: Row<TData>[],
  enabled: boolean,
  estimateSize: number,
  maxHeight: number
): VirtualRows<TData> {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)

  if (!enabled) {
    return {
      containerRef,
      visibleRows: rows,
      topPadding: 0,
      bottomPadding: 0,
      hasTopSpacer: false,
      hasBottomSpacer: false,
    }
  }

  const startIndex = Math.max(0, Math.floor(scrollTop / estimateSize) - virtualizationOverscan)
  const endIndex = Math.min(
    rows.length,
    Math.ceil((scrollTop + maxHeight) / estimateSize) + virtualizationOverscan
  )
  const topPadding = startIndex * estimateSize
  const bottomPadding = (rows.length - endIndex) * estimateSize

  return {
    containerRef,
    containerStyle: { maxHeight: `${maxHeight}px` },
    onScroll: (event) => setScrollTop(event.currentTarget.scrollTop),
    visibleRows: rows.slice(startIndex, endIndex),
    topPadding,
    bottomPadding,
    hasTopSpacer: topPadding > 0,
    hasBottomSpacer: bottomPadding > 0,
  }
}

export function DataTable<TData, TValue>({
  data,
  columns,
  emptyMessage,
  className,
  paginationClassName = 'mt-auto',
  enableRowSelection = false,
  toolbar,
  renderAfterPagination,
  getRowId,
  manualPagination = false,
  manualFiltering = false,
  manualSorting = false,
  pageCount,
  rowCount,
  isLoading = false,
  state,
  onRowSelectionChange,
  onColumnVisibilityChange,
  onSortingChange,
  onColumnFiltersChange,
  onGlobalFilterChange,
  onPaginationChange,
  enableVirtualization = false,
  virtualizationThreshold = 50,
  virtualizationEstimateSize = 52,
  virtualizationMaxHeight = 680,
}: DataTableProps<TData, TValue>) {
  const internal = useInternalTableState()
  const controlled: ControlledTableProps = {
    state,
    onRowSelectionChange,
    onColumnVisibilityChange,
    onSortingChange,
    onColumnFiltersChange,
    onGlobalFilterChange,
    onPaginationChange,
  }

  const table = useReactTable<TData>({
    data,
    columns,
    state: resolveTableState(controlled, internal),
    enableRowSelection,
    getRowId,
    ...resolveTableHandlers(controlled, internal),
    manualPagination,
    manualFiltering,
    manualSorting,
    pageCount,
    rowCount,
    getCoreRowModel: getCoreRowModel(),
    ...(manualPagination ? {} : { getPaginationRowModel: getPaginationRowModel() }),
    ...(manualFiltering
      ? {}
      : {
          getFilteredRowModel: getFilteredRowModel(),
          getFacetedRowModel: getFacetedRowModel(),
          getFacetedUniqueValues: getFacetedUniqueValues(),
        }),
    ...(manualSorting ? {} : { getSortedRowModel: getSortedRowModel() }),
  })

  const rows = table.getRowModel().rows
  const virtualized = !isLoading && enableVirtualization && rows.length > virtualizationThreshold
  const virtual = useVirtualRows(
    rows,
    virtualized,
    virtualizationEstimateSize,
    virtualizationMaxHeight
  )
  const columnCount = columns.length

  return (
    <div
      className={cn(
        'max-sm:has-[div[role="toolbar"]]:mb-16',
        'flex flex-1 flex-col gap-4',
        className
      )}
    >
      {toolbar ? <DataTableToolbar table={table} {...toolbar} /> : null}
      <div
        ref={virtual.containerRef}
        className='overflow-auto rounded-md border'
        style={virtual.containerStyle}
        onScroll={virtual.onScroll}
      >
        <Table>
          <DataTableHeader table={table} withAriaSort />
          <TableBody>
            {isLoading ? (
              <DataTableSkeletonRows columnCount={columnCount} />
            ) : rows?.length ? (
              <DataTableVirtualRows
                rows={virtual.visibleRows}
                columnCount={columnCount}
                topPadding={virtual.topPadding}
                bottomPadding={virtual.bottomPadding}
                hasTopSpacer={virtual.hasTopSpacer}
                hasBottomSpacer={virtual.hasBottomSpacer}
              />
            ) : (
              <DataTableEmptyRow columnCount={columnCount} message={emptyMessage} />
            )}
          </TableBody>
        </Table>
      </div>
      <DataTablePagination table={table} className={paginationClassName} />
      {renderAfterPagination?.(table)}
    </div>
  )
}
