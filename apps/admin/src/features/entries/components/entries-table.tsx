import type {
  PaginationState,
  RowSelectionState,
  SortingState,
  VisibilityState,
} from '@tanstack/react-table'
import { useEffect, useMemo, useState } from 'react'
import { DataTable } from '@/components/data-table'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { useIsMobile } from '@/hooks/use-mobile'
import { type NavigateFn, useTableUrlState } from '@/hooks/use-table-url-state'
import type { Entry } from '../api/entries-api'
import { EntriesBulkActions } from './entries-bulk-actions'
import { getEntriesColumns } from './entries-columns'

type EntriesTableProps = {
  tenantSlug: string
  data: Entry[]
  collection: CollectionDefinition
  totalRows: number
  search: Record<string, unknown>
  navigate: NavigateFn
  onSortingChange?: (sortParam: string | undefined) => void
}

export function EntriesTable({ tenantSlug, data, collection, totalRows, search, navigate, onSortingChange }: EntriesTableProps) {
  const mobile = useIsMobile()
  const columns = useMemo(() => getEntriesColumns(collection, tenantSlug, mobile), [collection, tenantSlug, mobile])

  // Keep desktop preferences intact while the phone layout stacks status below the title.
  const hiddenFields = useMemo(() => Object.fromEntries(
    columns.flatMap(column => column.id && !['select', 'title', 'actions'].includes(column.id)
      ? [[column.id, false]] : [])
  ), [columns])
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({})
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(hiddenFields)
  const [sorting, setSorting] = useState<SortingState>([])

  // R33 P2 (#23): report sorting upward as a server `sort` param instead of
  // sorting only the loaded page (manualSorting below).
  useEffect(() => {
    if (!onSortingChange) return
    const topLevel = new Set(['createdAt', 'updatedAt', 'slug'])
    const declared = new Set((collection.fields ?? []).map((f) => f.name))
    const terms: string[] = []
    for (const s of sorting) {
      const field = topLevel.has(s.id) ? s.id : declared.has(s.id) ? `data.${s.id}` : null
      if (field) terms.push(s.desc ? `-${field}` : field)
    }
    onSortingChange(terms.length > 0 ? terms.join(',') : undefined)
  }, [sorting, collection, onSortingChange])

  const {
    globalFilter,
    onGlobalFilterChange,
    columnFilters: urlColumnFilters,
    onColumnFiltersChange,
    pagination,
    onPaginationChange,
  } = useTableUrlState({
    search,
    navigate,
    pagination: { defaultPage: 1, defaultPageSize: 20 },
    globalFilter: { enabled: true, key: 'filter' },
    columnFilters: [{ columnId: 'status', searchKey: 'status', type: 'array' }],
  })

  const pageCount = Math.max(1, Math.ceil(totalRows / Math.max(1, pagination.pageSize)))

  return (
    <DataTable
      data={data}
      paginationClassName={totalRows <= 10 && pagination.pageIndex === 0 ? 'hidden' : 'mt-1'}
      className='max-md:gap-2 max-md:[&_[role=checkbox]]:relative max-md:[&_[role=checkbox]]:after:absolute max-md:[&_[role=checkbox]]:after:-inset-2 max-md:[&>div:has(>div[data-slot=table-container])]:border-0 [&_th:has([role=checkbox])]:w-10 [&_tbody_tr]:h-13 [&_tbody_tr:hover]:transform-none [&_tbody_tr:hover]:shadow-none [&_thead_th]:text-muted-foreground'
      columns={columns}
      emptyMessage='No entries found.'
      enableRowSelection
      getRowId={(entry) => entry.id}
      state={{
        sorting,
        pagination: pagination as PaginationState,
        globalFilter,
        rowSelection,
        columnFilters: urlColumnFilters,
        columnVisibility: mobile ? { ...hiddenFields, status: false, updatedAt: false } : columnVisibility,
      }}
      onPaginationChange={onPaginationChange}
      onGlobalFilterChange={onGlobalFilterChange}
      onColumnFiltersChange={onColumnFiltersChange}
      onRowSelectionChange={setRowSelection}
      onSortingChange={setSorting}
      onColumnVisibilityChange={setColumnVisibility}
      manualPagination
      manualFiltering
      manualSorting
      rowCount={totalRows}
      pageCount={pageCount}
      renderAfterPagination={(tbl) => <EntriesBulkActions table={tbl} />}
      enableVirtualization={!mobile}
      virtualizationThreshold={50}
      virtualizationEstimateSize={52}
      toolbar={{
        compact: true,
        searchPlaceholder: 'Search entries…',
        filters: [
          {
            columnId: 'status',
            title: 'Status',
            options: [
              { label: 'Draft', value: 'draft' },
              { label: 'Published', value: 'published' },
              { label: 'Scheduled', value: 'scheduled' },
              { label: 'Archived', value: 'archived' },
            ],
          },
        ],
      }}
    />
  )
}
