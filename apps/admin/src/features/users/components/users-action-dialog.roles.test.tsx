import { describe, expect, it, mock } from 'bun:test'
import { render, screen } from '@testing-library/react'
import { tenantScopedRoles } from '../data/data'

mock.module('@/components/select-dropdown', () => ({
  SelectDropdown: ({ items }: { items: Array<{ label: string; value: string }> }) => (
    <ul data-testid='role-options'>
      {items.map((item) => (
        <li key={item.value}>{item.label}</li>
      ))}
    </ul>
  ),
}))

if (typeof DocumentFragment === 'undefined') {
  ;(globalThis as { DocumentFragment?: typeof DocumentFragment }).DocumentFragment =
    (globalThis.window?.DocumentFragment as typeof DocumentFragment | undefined) ??
    class DocumentFragment {}
}

const { UsersActionDialog } = await import(`./users-action-dialog?bypass=${Date.now()}`)

describe('UsersActionDialog role options', () => {
  it('hides superadmin for tenant-scoped role options', () => {
    render(<UsersActionDialog open onOpenChange={() => {}} roleOptions={tenantScopedRoles} />)

    expect(screen.queryByText('Superadmin')).not.toBeInTheDocument()
    expect(screen.getByText('Admin')).toBeInTheDocument()
    expect(screen.getByText('Editor')).toBeInTheDocument()
    expect(screen.getByText('Viewer')).toBeInTheDocument()
  })
})
