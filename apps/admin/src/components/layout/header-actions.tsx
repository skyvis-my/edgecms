import { ConfigDrawer } from '@/components/config-drawer'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { SyncStatusIndicator } from '@/features/sync/components/sync-status-indicator'

/**
 * Standard header actions for authenticated pages
 *
 * Includes:
 * - Sync status indicator
 * - Theme switch
 * - Config drawer
 * - Profile dropdown
 */
export function HeaderActions() {
  return (
    <div className='ms-auto flex items-center space-x-4'>
      <SyncStatusIndicator />
      <ThemeSwitch />
      <ConfigDrawer />
      <ProfileDropdown />
    </div>
  )
}
