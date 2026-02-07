import { render, screen } from '@testing-library/react'
import { UsersActionDialog } from './users-action-dialog'

if (typeof DocumentFragment === 'undefined') {
  ;(globalThis as { DocumentFragment?: typeof DocumentFragment }).DocumentFragment =
    (globalThis.window?.DocumentFragment as typeof DocumentFragment | undefined) ??
    class DocumentFragment {}
}

const currentRow = {
  id: 'u1',
  firstName: 'John',
  lastName: 'Doe',
  username: 'jdoe',
  email: 'john@example.com',
  phoneNumber: '+12025550123',
  status: 'active',
  role: 'admin',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
} as const

describe('UsersActionDialog', () => {
  it('does not show phone number input in edit mode', () => {
    render(<UsersActionDialog open onOpenChange={() => {}} currentRow={currentRow} />)

    expect(screen.queryByLabelText('Phone Number')).not.toBeInTheDocument()
  })
})
