import { createFileRoute, Link, useParams } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useWebhook } from '@/features/webhooks/api'
import { DeliveryLog } from '@/features/webhooks/delivery-log'
import { WebhookForm } from '@/features/webhooks/webhook-form'
import { requireActiveTenantSlug } from '@/lib/tenant-route'

function WebhookEdit() {
  const { tenantSlug, webhookId } = useParams({ strict: false }) as {
    tenantSlug?: string
    webhookId: string
  }
  const webhooksPath = tenantSlug ? `/tenants/${tenantSlug}/webhooks` : '/webhooks'
  const { data: webhook, isLoading, error } = useWebhook(webhookId)

  return (
    <>
      <Header fixed>
        <Search />
        <div className='ms-auto flex items-center space-x-4'>
          <ThemeSwitch />
          <ConfigDrawer />
          <ProfileDropdown />
        </div>
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-center gap-2'>
          <Button variant='ghost' size='icon' asChild>
            <Link to={webhooksPath}>
              <ArrowLeft className='size-4' />
              <span className='sr-only'>Back to webhooks</span>
            </Link>
          </Button>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>
              {webhook ? 'Edit Webhook' : 'Loading...'}
            </h2>
            <p className='text-muted-foreground'>
              Update webhook configuration and view delivery logs
            </p>
          </div>
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-48 w-full' />
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load webhook. Please try again.
          </div>
        )}

        {webhook && (
          <div className='space-y-6'>
            <WebhookForm mode='edit' webhook={webhook} />
            <DeliveryLog webhookId={webhook.id} />
          </div>
        )}
      </Main>
    </>
  )
}

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug/webhooks/$webhookId')({
  beforeLoad: ({ location }) => {
    requireActiveTenantSlug(location.href)
  },
  component: WebhookEdit,
})
