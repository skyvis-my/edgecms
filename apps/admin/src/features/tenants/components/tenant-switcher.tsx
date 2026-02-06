import { useQueryClient } from '@tanstack/react-query'
import { Building2, Check, ChevronsUpDown } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { getCurrentTenantSlug, setCurrentTenantSlug, useTenants } from '../api'

export function TenantSwitcher() {
  const { isMobile } = useSidebar()
  const queryClient = useQueryClient()
  const { data: tenants = [] } = useTenants()

  const activeSlug = getCurrentTenantSlug()
  const activeTenant = activeSlug ? tenants.find((t) => t.slug === activeSlug) : null

  const handleTenantSwitch = (slug: string) => {
    setCurrentTenantSlug(slug)

    // Invalidate all queries to force refetch with new tenant context
    queryClient.invalidateQueries()

    // Reload the page to update the URL and reset state
    window.location.reload()
  }

  const handleGlobalMode = () => {
    setCurrentTenantSlug(null)
    queryClient.invalidateQueries()
    window.location.reload()
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size='lg'
              className='data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground'
            >
              <div className='flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground'>
                <Building2 className='size-4' />
              </div>
              <div className='grid flex-1 text-start text-sm leading-tight'>
                <span className='truncate font-semibold'>
                  {activeTenant ? activeTenant.name : 'EdgeCMS'}
                </span>
                <span className='truncate text-xs'>
                  {activeTenant ? activeTenant.slug : 'Super Admin'}
                </span>
              </div>
              <ChevronsUpDown className='ms-auto' />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className='w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-lg'
            align='start'
            side={isMobile ? 'bottom' : 'right'}
            sideOffset={4}
          >
            <DropdownMenuLabel className='text-xs text-muted-foreground'>Tenants</DropdownMenuLabel>

            {/* Super Admin / Global Mode */}
            <DropdownMenuItem onClick={handleGlobalMode} className='gap-2 p-2'>
              <div className='flex size-6 items-center justify-center rounded-sm border'>
                <Building2 className='size-4 shrink-0' />
              </div>
              <div className='flex flex-1 items-center justify-between'>
                <span>Super Admin</span>
                {!activeSlug && <Check className='size-4' />}
              </div>
            </DropdownMenuItem>

            {tenants.length > 0 && <DropdownMenuSeparator />}

            {/* Tenant List */}
            {tenants.map((tenant) => (
              <DropdownMenuItem
                key={tenant.slug}
                onClick={() => handleTenantSwitch(tenant.slug)}
                className='gap-2 p-2'
              >
                <div className='flex size-6 items-center justify-center rounded-sm border'>
                  <Building2 className='size-4 shrink-0' />
                </div>
                <div className='flex flex-1 flex-col'>
                  <span className='text-sm font-medium'>{tenant.name}</span>
                  <span className='text-xs text-muted-foreground'>{tenant.slug}</span>
                </div>
                {activeSlug === tenant.slug && <Check className='size-4' />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
