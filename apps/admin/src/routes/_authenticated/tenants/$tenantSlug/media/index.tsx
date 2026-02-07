import { createFileRoute } from '@tanstack/react-router'
import { MediaManager } from '@/features/assets/media-manager'
import { requireActiveTenantSlug } from '@/lib/tenant-route'

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug/media/')({
  beforeLoad: ({ location }) => {
    requireActiveTenantSlug(location.href)
  },
  component: MediaPage,
})

function MediaPage() {
  return <MediaManager />
}
