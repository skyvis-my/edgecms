import React, { useState } from 'react'
import useDialogState from '@/hooks/use-dialog-state'
import type { User } from '../data/schema'

type UsersDialogType = 'invite' | 'add' | 'edit' | 'delete'

type UsersContextType = {
  open: UsersDialogType | null
  setOpen: (str: UsersDialogType | null) => void
  currentRow: User | null
  setCurrentRow: React.Dispatch<React.SetStateAction<User | null>>
  // PE-233: invite/edit/delete are tenant-membership operations. On the
  // global users page there is no tenantSlug and no global endpoint, so
  // triggers must not render (they previously hard-errored on submit).
  tenantScoped: boolean
}

const UsersContext = React.createContext<UsersContextType | null>(null)

export function UsersProvider({
  children,
  tenantSlug,
}: {
  children: React.ReactNode
  tenantSlug?: string
}) {
  const [open, setOpen] = useDialogState<UsersDialogType>(null)
  const [currentRow, setCurrentRow] = useState<User | null>(null)

  return (
    <UsersContext value={{ open, setOpen, currentRow, setCurrentRow, tenantScoped: Boolean(tenantSlug) }}>
      {children}
    </UsersContext>
  )
}

// PE-233: optional variant for surfaces rendered without the provider
// (standalone bulk-actions tests/story). Absent provider keeps the
// tenant-scoped default; the page-mounted provider governs in-app.
// eslint-disable-next-line react-refresh/only-export-components
export const useUsersOptional = () => React.useContext(UsersContext)

// eslint-disable-next-line react-refresh/only-export-components
export const useUsers = () => {
  const usersContext = React.useContext(UsersContext)

  if (!usersContext) {
    throw new Error('useUsers has to be used within <UsersContext>')
  }

  return usersContext
}
