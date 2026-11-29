import { describe, expect, it } from 'bun:test'
import {
  type ColumnDef,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table'
import { render, screen } from '@testing-library/react'
import { DataTableHeader, DataTableRows } from './table-sections'

type Person = { name: string; age: number }

const people: Person[] = [
  { name: 'Ada', age: 36 },
  { name: 'Linus', age: 54 },
]

const columns: ColumnDef<Person>[] = [
  {
    accessorKey: 'name',
    header: 'Name',
    meta: { className: 'meta-shared', thClassName: 'meta-th', tdClassName: 'meta-td' },
  },
  { accessorKey: 'age', header: 'Age' },
]

function TableSections({ withAriaSort = false }: { withAriaSort?: boolean }) {
  const table = useReactTable<Person>({
    data: people,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  return (
    <table>
      <DataTableHeader table={table} withAriaSort={withAriaSort} />
      <tbody>
        <DataTableRows rows={table.getRowModel().rows} />
      </tbody>
    </table>
  )
}

function headerCells(container: HTMLElement) {
  return Array.from(container.querySelectorAll('th'))
}

describe('DataTableHeader', () => {
  it('renders one header cell per column', () => {
    const { container } = render(<TableSections />)
    const heads = headerCells(container)
    expect(heads.length).toBe(2)
    expect(heads[0]?.textContent).toBe('Name')
    expect(heads[1]?.textContent).toBe('Age')
  })

  it('omits aria-sort unless withAriaSort is set', () => {
    const { container, unmount } = render(<TableSections />)
    expect(headerCells(container)[0]?.getAttribute('aria-sort')).toBeNull()
    unmount()

    const sorted = render(<TableSections withAriaSort />)
    expect(headerCells(sorted.container)[0]?.getAttribute('aria-sort')).toBe('none')
  })

  it('applies column meta classes to header cells', () => {
    const { container } = render(<TableSections />)
    const head = headerCells(container)[0]!
    expect(head.className).toContain('meta-shared')
    expect(head.className).toContain('meta-th')
  })
})

describe('DataTableRows', () => {
  it('renders a row and cells per row of data', () => {
    render(<TableSections />)
    expect(screen.getByText('Ada')).toBeDefined()
    expect(screen.getByText('Linus')).toBeDefined()
    expect(screen.getAllByRole('row').length).toBe(3)
  })

  it('applies column meta classes to body cells', () => {
    render(<TableSections />)
    const cell = screen.getByText('Ada').closest('td')
    expect(cell?.className).toContain('meta-shared')
    expect(cell?.className).toContain('meta-td')
  })
})
