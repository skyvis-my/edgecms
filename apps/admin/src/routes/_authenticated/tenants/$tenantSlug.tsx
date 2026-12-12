import { createFileRoute, redirect } from '@tanstack/react-router'
import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/features/tenants/api'

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug')({
  beforeLoad: ({ params, location, preload }) => {
    // A switch clears active queries and tokens. Preloading a link or
    // navigating inside this tenant must leave those observers connected.
    if (!preload && getCurrentTenantSlug() !== params.tenantSlug) {
      setCurrentTenantSlug(params.tenantSlug)
    }
    const canonicalTenantRoot = `/tenants/${params.tenantSlug}`
    const normalizedPath = location.pathname?.replace(/\/+$/, '') || canonicalTenantRoot

    if (normalizedPath !== canonicalTenantRoot) {
      return
    }

    throw redirect({
      to: '/tenants/$tenantSlug/collections',
      params: { tenantSlug: params.tenantSlug },
    })
  },
})
