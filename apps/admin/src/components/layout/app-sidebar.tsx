import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarRail,
} from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { useCollections } from '@/features/collections/api/collections-api'
import { getCurrentTenantSlug } from '@/features/tenants/api'
import { TenantSwitcher } from '@/features/tenants/components/tenant-switcher'
import { useSession } from '@/lib/auth-client'
// import { AppTitle } from './app-title'
import { buildNavGroups } from './data/build-nav-groups'
import { getSidebarNavGroups, sidebarData } from './data/sidebar-data'
import { NavGroup } from './nav-group'
import { NavUser } from './nav-user'

export function AppSidebar() {
  const { collapsible, variant } = useLayout()
  const { data: sessionData } = useSession()
  const { data: collections } = useCollections()
  const sessionUser = sessionData?.user
  const activeTenantSlug = getCurrentTenantSlug()
  const navGroups = buildNavGroups(getSidebarNavGroups(activeTenantSlug), collections)
  const sidebarUser = {
    name: sessionUser?.name ?? sidebarData.user.name,
    email: sessionUser?.email ?? sidebarData.user.email,
    avatar: sessionUser?.image ?? sidebarData.user.avatar,
  }

  return (
    <Sidebar collapsible={collapsible} variant={variant}>
      <SidebarHeader>
        <TenantSwitcher />

        {/* Replace <TenantSwitcher /> with the following <AppTitle />
         /* if you want to use the normal app title instead of tenant switcher dropdown */}
        {/* <AppTitle /> */}
      </SidebarHeader>
      <SidebarContent>
        {navGroups.map((props) => (
          <NavGroup key={props.title} {...props} />
        ))}
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={sidebarUser} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
