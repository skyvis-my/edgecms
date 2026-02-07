import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { Building2, Check, ChevronsUpDown, Clock3, Globe, MoveRight } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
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
import {
  buildTenantAdminUrl,
  buildTenantRedirectUrl,
  isTenantManagementPath,
  resolveTenantSlugFromLocation,
} from '@/lib/tenant-route'
import { cn } from '@/lib/utils'
import { getCurrentTenantSlug, setCurrentTenantSlug, useTenants } from '../api'
import {
  extractTenantSlugFromHistoryPath,
  getTenantHistoryStorageKey,
  readTenantHistory,
  recordTenantHistory,
  type TenantHistoryItem,
} from './tenant-history'

export function TenantSwitcher() {
  const { isMobile } = useSidebar()
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: tenants = [] } = useTenants()
  const [history, setHistory] = useState<TenantHistoryItem[]>([])

  const activeSlugFromUrl =
    typeof window !== 'undefined' ? resolveTenantSlugFromLocation(window.location.href) : null
  const activeSlug = activeSlugFromUrl
  const activeTenant = activeSlug ? tenants.find((t) => t.slug === activeSlug) : null
  const historyStorageKey = useMemo(() => getTenantHistoryStorageKey(activeSlug), [activeSlug])

  const handleTenantSwitch = (slug: string) => {
    const pathname = location.pathname || '/'
    const currentPath = `${pathname}${window.location.search}${window.location.hash}`
    const targetPath = isTenantManagementPath(pathname) || pathname.startsWith('/admin/')
      ? buildTenantAdminUrl(slug)
      : buildTenantRedirectUrl(currentPath, slug)

    setCurrentTenantSlug(slug)
    queryClient.invalidateQueries()
    window.location.assign(targetPath)
  }

  const handleGlobalMode = () => {
    setCurrentTenantSlug(null)
    queryClient.invalidateQueries()
    window.location.assign('/admin/tenants')
  }

  useEffect(() => {
    setHistory(readTenantHistory(historyStorageKey))
  }, [historyStorageKey])

  useEffect(() => {
    const currentSlug = getCurrentTenantSlug()
    if (activeSlugFromUrl && activeSlugFromUrl !== currentSlug) {
      setCurrentTenantSlug(activeSlugFromUrl)
      queryClient.invalidateQueries()
      return
    }
    if (!activeSlugFromUrl && currentSlug) {
      setCurrentTenantSlug(null)
      queryClient.invalidateQueries()
    }
  }, [activeSlugFromUrl, queryClient])

  useEffect(() => {
    const pathname = location.pathname || '/'
    const next = recordTenantHistory(historyStorageKey, pathname, undefined, activeSlug)
    setHistory(next)
  }, [activeSlug, historyStorageKey, location.pathname])

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size='lg'
              className={cn(
                'h-auto min-h-14 rounded-xl border border-sidebar-border/70 bg-gradient-to-b from-sidebar-accent/60 to-sidebar-accent/20 p-3',
                'data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground'
              )}
            >
              <div className='flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary/85 text-sidebar-primary-foreground shadow-sm'>
                <Building2 className='size-4' />
              </div>
              <div className='grid flex-1 text-start leading-tight'>
                <span className='truncate text-sm font-semibold'>
                  {activeTenant ? activeTenant.name : 'EdgeCMS'}
                </span>
                <span className='truncate text-xs text-sidebar-foreground/70'>
                  {activeTenant
                    ? activeTenant.name === activeTenant.slug
                      ? 'Tenant'
                      : activeTenant.slug
                    : 'Super Admin'}
                </span>
              </div>
              <span className='rounded-md border border-sidebar-border/70 bg-sidebar/80 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-sidebar-foreground/80 group-data-[collapsible=icon]:hidden'>
                {activeTenant ? 'Tenant' : 'Global'}
              </span>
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
                  {tenant.name !== tenant.slug && (
                    <span className='text-xs text-muted-foreground'>{tenant.slug}</span>
                  )}
                </div>
                {activeSlug === tenant.slug && <Check className='size-4' />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>

      <SidebarMenuItem className='group-data-[collapsible=icon]:hidden'>
        <div className='rounded-xl border border-sidebar-border/60 bg-sidebar-accent/20 p-2'>
          <div className='mb-2 flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-sidebar-foreground/60'>
            <Clock3 className='size-3.5' />
            <span>Recent History</span>
          </div>
          <div className='space-y-1'>
            {history.slice(0, 5).map((entry) => {
              const tenantSlug = extractTenantSlugFromHistoryPath(entry.path)
              return (
                <button
                  type='button'
                  key={entry.path}
                  onClick={() => navigate({ to: entry.path })}
                  className='group/history flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                >
                  <span className='truncate'>
                    <span className='font-semibold text-sidebar-foreground/95'>{entry.label}</span>
                    {tenantSlug ? (
                      <span className='font-normal text-sidebar-foreground/70'>
                        {' '}
                        - {tenantSlug}
                      </span>
                    ) : null}
                  </span>
                  <MoveRight className='size-3.5 opacity-0 transition-opacity group-hover/history:opacity-100' />
                </button>
              )
            })}
            {history.length === 0 && (
              <div className='px-2 py-1.5 text-xs text-sidebar-foreground/50'>
                No recent history
              </div>
            )}
          </div>
        </div>
      </SidebarMenuItem>

      <SidebarMenuItem className='group-data-[collapsible=icon]:hidden'>
        <div className='flex items-center gap-2 rounded-lg px-2 py-1 text-[11px] text-sidebar-foreground/60'>
          <Globe className='size-3.5' />
          <span className='truncate'>
            {activeTenant ? `${activeTenant.slug}.edgecms.local` : 'global.edgecms.local'}
          </span>
        </div>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
