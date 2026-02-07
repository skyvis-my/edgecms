import { createFileRoute } from '@tanstack/react-router'
import { WebhookList } from '@/features/webhooks/webhook-list'

export const Route = createFileRoute('/_authenticated/webhooks/')({
  component: WebhookList,
})
