import '../../../../test-utils/setup'
import { expect, it } from 'bun:test'
import { renderHook } from '@testing-library/react'
import {
  getCoreRowModel,
  getFacetedRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  useReactTable,
} from '@tanstack/react-table'
import type { CollectionDefinition } from '../api/collections-api'
import { collectionsColumns } from './collections-columns'

const data = [
  { name: 'Posts', singleton: false },
  { name: 'Home', singleton: true },
  { name: 'Articles', singleton: false },
] as CollectionDefinition[]

it('counts and filters both collection types using the toolbar values', () => {
  const { result, rerender } = renderHook((selection: string[]) => useReactTable({
    data,
    columns: collectionsColumns,
    state: { columnFilters: [{ id: 'singleton', value: selection }] },
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getFacetedRowModel: getFacetedRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
  }), { initialProps: ['false'] })

  const names = () => result.current.getRowModel().rows.map((row) => row.original.name)
  expect(names()).toEqual(['Posts', 'Articles'])
  const counts = result.current.getColumn('singleton')!.getFacetedUniqueValues()
  expect(counts.get('false')).toBe(2)
  expect(counts.get('true')).toBe(1)
  rerender(['true'])
  expect(names()).toEqual(['Home'])
  rerender(['true', 'false'])
  expect(names()).toEqual(['Posts', 'Home', 'Articles'])
})
