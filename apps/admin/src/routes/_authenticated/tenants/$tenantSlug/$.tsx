import { createFileRoute, redirect } from '@tanstack/react-router'
import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/features/tenants/api'

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug/$')({
  beforeLoad: ({ params, preload }) => {
    // A switch clears active queries and tokens. Preloading a link or
    // navigating inside this tenant must leave those observers connected.
    if (!preload && getCurrentTenantSlug() !== params.tenantSlug) {
      setCurrentTenantSlug(params.tenantSlug)
    }
    const splat = (params as { _splat?: string })._splat
    const targetPath = splat ? `/${splat}` : '/collections'
    const maskedPath = splat
      ? `/tenants/${params.tenantSlug}/${splat}`
      : `/tenants/${params.tenantSlug}/collections`
    throw redirect({
      to: targetPath,
      mask: {
        to: maskedPath,
      },
    })
  },
})
