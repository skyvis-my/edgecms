import { describe, expect, it } from 'bun:test'
import { type ColumnDef } from '@tanstack/react-table'
import { fireEvent, render, screen } from '@testing-library/react'
import { DataTable } from './data-table'

type Person = { name: string; age: number }

const columns: ColumnDef<Person>[] = [
  {
    accessorKey: 'name',
    header: 'Name',
    meta: { className: 'meta-shared', thClassName: 'meta-th', tdClassName: 'meta-td' },
  },
  { accessorKey: 'age', header: 'Age' },
]

function people(count: number): Person[] {
  return Array.from({ length: count }, (_, index) => ({ name: `row-${index}`, age: index }))
}

function withinBody(container: HTMLElement) {
  const rows = Array.from(container.querySelectorAll('tbody tr'))
  return {
    rows,
    scrollContainer: container.querySelector('[data-slot="table-container"]')!.parentElement!,
  }
}

describe('DataTable', () => {
  it('renders sortable headers and data rows with column meta classes', () => {
    render(
      <DataTable data={[{ name: 'Ada', age: 36 }]} columns={columns} emptyMessage='No rows' />
    )

    const heads = Array.from(document.querySelectorAll('th'))
    expect(heads.map((head) => head.getAttribute('aria-sort'))).toEqual(['none', 'none'])
    expect(heads[0]?.className).toContain('meta-th')
    expect(screen.getByText('Ada').closest('td')?.className).toContain('meta-td')
  })

  it('renders five skeleton rows while loading', () => {
    const { container } = render(
      <DataTable data={[]} columns={columns} emptyMessage='No rows' isLoading />
    )

    expect(withinBody(container).rows.length).toBe(5)
    expect(container.querySelectorAll('tbody td').length).toBe(10)
  })

  it('renders the empty message spanning every column', () => {
    render(<DataTable data={[]} columns={columns} emptyMessage='Nothing here' />)

    const cell = screen.getByText('Nothing here').closest('td')
    expect(cell?.getAttribute('colspan')).toBe('2')
    expect(cell?.className).toContain('h-24')
  })

  it('renders the first page with no spacers when virtualization is off', () => {
    const { container } = render(
      <DataTable data={people(30)} columns={columns} emptyMessage='No rows' />
    )
    const { rows, scrollContainer } = withinBody(container)

    expect(rows.length).toBe(10)
    expect(container.querySelectorAll('tbody td[style]').length).toBe(0)
    expect(scrollContainer.hasAttribute('style')).toBe(false)
  })

  it('pads the tail without a leading spacer when virtualized at the top', () => {
    const { container } = render(
      <DataTable
        data={people(30)}
        columns={columns}
        emptyMessage='No rows'
        manualPagination
        enableVirtualization
        virtualizationThreshold={5}
      />
    )
    const { rows, scrollContainer } = withinBody(container)

    expect(scrollContainer.getAttribute('style')).toContain('max-height: 680px')
    expect(rows.length).toBe(23)
    expect(rows[0]?.querySelector('td')?.hasAttribute('style')).toBe(false)
    expect(rows[rows.length - 1]?.firstElementChild?.getAttribute('style')).toContain('416px')
    expect(rows[rows.length - 1]?.firstElementChild?.getAttribute('colspan')).toBe('2')
    expect(screen.getByText('row-21')).toBeDefined()
    expect(screen.queryByText('row-22')).toBeNull()
  })

  it('renders a leading spacer and drops scrolled-away rows', () => {
    const { container } = render(
      <DataTable
        data={people(30)}
        columns={columns}
        emptyMessage='No rows'
        manualPagination
        enableVirtualization
        virtualizationThreshold={5}
      />
    )
    fireEvent.scroll(withinBody(container).scrollContainer, { target: { scrollTop: 520 } })

    const { rows } = withinBody(container)
    expect(rows.length).toBe(29)
    expect(rows[0]?.firstElementChild?.getAttribute('style')).toContain('104px')
    expect(rows[rows.length - 1]?.querySelectorAll('td').length).toBe(2)
    expect(screen.queryByText('row-0')).toBeNull()
    expect(screen.getByText('row-2')).toBeDefined()
    expect(screen.getByText('row-29')).toBeDefined()
  })
})
