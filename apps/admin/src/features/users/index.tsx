import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import type { NavigateFn } from '@/hooks/use-table-url-state'
import { USERS_MAX_PER_PAGE, useUsers } from './api'
import { UsersDialogs } from './components/users-dialogs'
import { UsersPrimaryButtons } from './components/users-primary-buttons'
import { UsersProvider } from './components/users-provider'
import { UsersTable } from './components/users-table'
import { roles, type UserRoleOption } from './data/data'

type UsersPageProps = {
  search: Record<string, unknown>
  navigate: NavigateFn
  roleOptions?: readonly UserRoleOption[]
  tenantSlug?: string
}

export function UsersPage({ search, navigate, roleOptions = roles, tenantSlug }: UsersPageProps) {
  // The route search schema already carries page/pageSize
  // (routes/_authenticated/admin/users/index.tsx and
  // routes/_authenticated/tenants/$tenantSlug/users/index.tsx), so the listing
  // window lives in the URL and is requested from the server.
  const page = typeof search.page === 'number' && search.page >= 1 ? Math.floor(search.page) : 1
  const pageSize =
    typeof search.pageSize === 'number' && search.pageSize >= 1
      ? Math.min(USERS_MAX_PER_PAGE, Math.floor(search.pageSize))
      : USERS_MAX_PER_PAGE

  const { data, isLoading, error } = useUsers(tenantSlug, { page, perPage: pageSize })
  const users = data?.users ?? []
  const pagination = data?.pagination
  // The server echoes the effective window, so the page count is derived from
  // its total/perPage rather than the array length (which is one page only).
  const pageCount = pagination
    ? Math.max(1, Math.ceil(pagination.total / pagination.perPage))
    : 1

  return (
    <UsersProvider>
      <AuthPageHeader />

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>User List</h2>
            <p className='text-muted-foreground'>Manage your users and their roles here.</p>
          </div>
          <UsersPrimaryButtons />
        </div>
        <UsersTable
          data={users}
          search={search}
          navigate={navigate}
          roleOptions={roleOptions}
          isLoading={isLoading}
          manualPagination
          pageCount={pageCount}
          error={error}
        />
      </Main>

      <UsersDialogs roleOptions={roleOptions} tenantSlug={tenantSlug} />
    </UsersProvider>
  )
}
