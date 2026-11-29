import { beforeEach, describe, expect, it } from 'bun:test'
import type { ColumnFiltersState, OnChangeFn, PaginationState } from '@tanstack/react-table'
import { renderHook, act } from '@testing-library/react'
import type { NavigateFn } from './use-table-url-state'
import { useTableUrlState } from './use-table-url-state'

describe('useTableUrlState', () => {
  let navigateCalls: Array<{ search: unknown; replace?: boolean }>
  type SearchPatch = Record<string, unknown>
  type TableOptions = Omit<Parameters<typeof useTableUrlState>[0], 'search' | 'navigate'>

  function createNavigate(): NavigateFn {
    navigateCalls = []
    return (opts) => {
      navigateCalls.push(opts)
    }
  }

  function renderTable(search: SearchPatch = {}, options: TableOptions = {}) {
    const navigate = createNavigate()
    const { result } = renderHook(() => useTableUrlState({ search, navigate, ...options }))
    return result
  }

  function patchForPagination(update: OnChangeFn<PaginationState>, search: SearchPatch = {}) {
    const result = renderTable(search)
    act(() => {
      result.current.onPaginationChange(update)
    })
    return searchPatch()
  }

  function patchForGlobalFilter(value: string, options: TableOptions = {}, prev: SearchPatch = {}) {
    const result = renderTable(prev, options)
    act(() => {
      result.current.onGlobalFilterChange!(value)
    })
    return searchPatch(prev)
  }

  function patchForColumnFilters(
    filters: ColumnFiltersState,
    options: TableOptions = {},
    prev: SearchPatch = {}
  ) {
    const result = renderTable(prev, options)
    act(() => {
      result.current.onColumnFiltersChange(filters)
    })
    return searchPatch(prev)
  }

  function searchPatch(prev: SearchPatch = {}): SearchPatch {
    const buildSearch = navigateCalls[0].search as (previous: SearchPatch) => SearchPatch
    return buildSearch(prev)
  }

  beforeEach(() => {
    navigateCalls = []
  })

  describe('pagination', () => {
    it('returns default pagination when no URL params are present', () => {
      const result = renderTable()

      expect(result.current.pagination).toEqual({ pageIndex: 0, pageSize: 10 })
    })

    it('reads page from URL search params (1-indexed to 0-indexed)', () => {
      const result = renderTable({ page: 3 })

      expect(result.current.pagination.pageIndex).toBe(2) // page 3 = index 2
    })

    it('reads pageSize from URL search params', () => {
      const result = renderTable({ pageSize: 25 })

      expect(result.current.pagination.pageSize).toBe(25)
    })

    it('uses custom page and pageSize keys', () => {
      const result = renderTable(
        { p: 5, ps: 50 },
        { pagination: { pageKey: 'p', pageSizeKey: 'ps' } }
      )

      expect(result.current.pagination).toEqual({ pageIndex: 4, pageSize: 50 })
    })

    it('uses custom default page and pageSize', () => {
      const result = renderTable(
        {},
        { pagination: { defaultPage: 1, defaultPageSize: 20 } }
      )

      expect(result.current.pagination).toEqual({ pageIndex: 0, pageSize: 20 })
    })

    it('clamps pageIndex to minimum 0', () => {
      const result = renderTable({ page: 0 })

      expect(result.current.pagination.pageIndex).toBe(0)
    })

    it('onPaginationChange navigates with 1-indexed page', () => {
      const patch = patchForPagination({ pageIndex: 2, pageSize: 10 })

      expect(navigateCalls.length).toBe(1)
      expect(patch.page).toBe(3) // pageIndex 2 => page 3
    })

    it('onPaginationChange omits default page from URL', () => {
      const patch = patchForPagination({ pageIndex: 0, pageSize: 10 })

      expect(patch.page).toBeUndefined()
    })

    it('onPaginationChange omits default pageSize from URL', () => {
      const patch = patchForPagination({ pageIndex: 0, pageSize: 10 })

      expect(patch.pageSize).toBeUndefined()
    })

    it('onPaginationChange includes non-default pageSize in URL', () => {
      const patch = patchForPagination({ pageIndex: 0, pageSize: 50 })

      expect(patch.pageSize).toBe(50)
    })

    it('onPaginationChange accepts a function updater', () => {
      const patch = patchForPagination(
        (prev) => ({ pageIndex: prev.pageIndex + 1, pageSize: prev.pageSize }),
        { page: 2 }
      )

      expect(patch.page).toBe(3)
    })
  })

  describe('globalFilter', () => {
    it('returns empty string as default global filter', () => {
      const result = renderTable()

      expect(result.current.globalFilter).toBe('')
    })

    it('reads global filter from URL search params', () => {
      const result = renderTable({ filter: 'hello' })

      expect(result.current.globalFilter).toBe('hello')
    })

    it('uses custom global filter key', () => {
      const result = renderTable({ q: 'search-term' }, { globalFilter: { key: 'q' } })

      expect(result.current.globalFilter).toBe('search-term')
    })

    it('returns undefined when globalFilter is disabled', () => {
      const result = renderTable({}, { globalFilter: { enabled: false } })

      expect(result.current.globalFilter).toBeUndefined()
      expect(result.current.onGlobalFilterChange).toBeUndefined()
    })

    it('onGlobalFilterChange navigates with the new filter value', () => {
      const patch = patchForGlobalFilter('new-filter')

      expect(navigateCalls.length).toBe(1)
      expect(patch.filter).toBe('new-filter')
    })

    it('onGlobalFilterChange trims filter value by default', () => {
      const patch = patchForGlobalFilter('  trimmed  ')

      expect(patch.filter).toBe('trimmed')
    })

    it('onGlobalFilterChange does not trim when trim is false', () => {
      const patch = patchForGlobalFilter('  not trimmed  ', { globalFilter: { trim: false } })

      expect(patch.filter).toBe('  not trimmed  ')
    })

    it('onGlobalFilterChange resets page to undefined', () => {
      const patch = patchForGlobalFilter('search', {}, { page: 3 })

      expect(patch.page).toBeUndefined()
    })

    it('onGlobalFilterChange sets filter to undefined for empty string', () => {
      const patch = patchForGlobalFilter('', {}, { filter: 'old' })

      expect(patch.filter).toBeUndefined()
    })
  })

  describe('columnFilters', () => {
    const statusFilter = { columnId: 'status', searchKey: 'status', type: 'string' }
    const tagsFilter = { columnId: 'tags', searchKey: 'tags', type: 'array' }

    it('returns empty column filters when no config is provided', () => {
      const result = renderTable()

      expect(result.current.columnFilters).toEqual([])
    })

    it('deserializes string column filter from search params', () => {
      const result = renderTable({ status: 'active' }, { columnFilters: [statusFilter] })

      expect(result.current.columnFilters).toEqual([{ id: 'status', value: 'active' }])
    })

    it('ignores empty string column filter values', () => {
      const result = renderTable({ status: '' }, { columnFilters: [statusFilter] })

      expect(result.current.columnFilters).toEqual([])
    })

    it('ignores whitespace-only string column filter values', () => {
      const result = renderTable({ status: '   ' }, { columnFilters: [statusFilter] })

      expect(result.current.columnFilters).toEqual([])
    })

    it('deserializes array column filter from search params', () => {
      const result = renderTable({ tags: ['a', 'b'] }, { columnFilters: [tagsFilter] })

      expect(result.current.columnFilters).toEqual([{ id: 'tags', value: ['a', 'b'] }])
    })

    it('ignores empty array column filter values', () => {
      const result = renderTable({ tags: [] }, { columnFilters: [tagsFilter] })

      expect(result.current.columnFilters).toEqual([])
    })

    it('uses custom deserialize for column filters', () => {
      const result = renderTable(
        { status: 'ACTIVE' },
        {
          columnFilters: [
            {
              ...statusFilter,
              deserialize: (v) => (typeof v === 'string' ? v.toLowerCase() : v),
            },
          ],
        }
      )

      expect(result.current.columnFilters).toEqual([{ id: 'status', value: 'active' }])
    })

    it('onColumnFiltersChange navigates with serialized filter values', () => {
      const patch = patchForColumnFilters([{ id: 'status', value: 'draft' }], {
        columnFilters: [statusFilter],
      })

      expect(navigateCalls.length).toBe(1)
      expect(patch.status).toBe('draft')
    })

    it('onColumnFiltersChange resets page when filters change', () => {
      const patch = patchForColumnFilters(
        [{ id: 'status', value: 'active' }],
        { columnFilters: [statusFilter] },
        { page: 5 }
      )

      expect(patch.page).toBeUndefined()
    })

    it('onColumnFiltersChange removes filter key when value is empty string', () => {
      const patch = patchForColumnFilters([], { columnFilters: [statusFilter] }, { status: 'active' })

      expect(patch.status).toBeUndefined()
    })

    it('onColumnFiltersChange uses custom serialize', () => {
      const patch = patchForColumnFilters([{ id: 'status', value: 'active' }], {
        columnFilters: [
          {
            ...statusFilter,
            serialize: (v) => (typeof v === 'string' ? v.toUpperCase() : v),
          },
        ],
      })

      expect(patch.status).toBe('ACTIVE')
    })

    it('onColumnFiltersChange removes array filter key when value is empty', () => {
      const patch = patchForColumnFilters([], { columnFilters: [tagsFilter] }, { tags: ['a'] })

      expect(patch.tags).toBeUndefined()
    })
  })

  describe('ensurePageInRange', () => {
    function navigateWithinRange(pageCount: number, resetTo?: 'first' | 'last', search: SearchPatch = {}) {
      const result = renderTable(search)
      act(() => {
        result.current.ensurePageInRange(pageCount, resetTo ? { resetTo } : undefined)
      })
      return result
    }

    it('navigates to first page when current page exceeds pageCount', () => {
      navigateWithinRange(5, undefined, { page: 10 })

      expect(navigateCalls.length).toBe(1)
      expect(navigateCalls[0].replace).toBe(true)
      expect(searchPatch({ page: 10 }).page).toBeUndefined() // undefined = default (first page)
    })

    it('navigates to last page when resetTo is "last"', () => {
      navigateWithinRange(5, 'last', { page: 10 })

      expect(searchPatch({ page: 10 }).page).toBe(5)
    })

    it('does not navigate when current page is within range', () => {
      navigateWithinRange(5, undefined, { page: 3 })

      expect(navigateCalls.length).toBe(0)
    })

    it('does not navigate when pageCount is 0', () => {
      navigateWithinRange(0, undefined, { page: 1 })

      expect(navigateCalls.length).toBe(0)
    })

    it('does not navigate when page equals pageCount', () => {
      navigateWithinRange(5, undefined, { page: 5 })

      expect(navigateCalls.length).toBe(0)
    })

    it('uses default page when page is not in search params', () => {
      navigateWithinRange(5)

      expect(navigateCalls.length).toBe(0)
    })
  })
})
