import { createFileRoute, redirect } from '@tanstack/react-router'
import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/features/tenants/api'

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug')({
  beforeLoad: ({ params, location, preload }) => {
    // Intent/viewport preloads must not switch the active tenant scope (that
    // drops tokens + query cache for the page still in use). Membership is
    // server-enforced; real navigations still commit.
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
