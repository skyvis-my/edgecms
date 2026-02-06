import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { edenDelete, edenGet, edenPost, edenPut } from '@/lib/eden-client'

/**
 * Query key factory for webhooks
 */
export const webhooksKeys = {
  all: ['webhooks'] as const,
  detail: (id: string) => ['webhooks', id] as const,
  deliveries: (webhookId: string) => ['webhooks', webhookId, 'deliveries'] as const,
}

/**
 * Type definitions matching the API schemas
 */
export type WebhookEventType =
  | 'entry.created'
  | 'entry.updated'
  | 'entry.deleted'
  | 'entry.published'
  | 'entry.unpublished'
  | 'entry.scheduled'
  | 'relation.linked'
  | 'relation.unlinked'
  | 'collection.created'
  | 'collection.updated'
  | 'collection.deleted'
  | 'entry.bulk_updated'

export type WebhookStatus = 'enabled' | 'disabled'

export type WebhookDefinition = {
  id: string
  url: string
  events: WebhookEventType[]
  customHeaders: Record<string, string>
  secret: string
  retryConfig: {
    maxRetries: number
    timeout: number
  }
  status: WebhookStatus
  lastDeliveryStatus?: 'delivered' | 'failed' | 'pending'
  lastDeliveryAt?: string
  createdAt: string
  updatedAt: string
}

export type CreateWebhookInput = {
  url: string
  events: WebhookEventType[]
  customHeaders?: Record<string, string>
  retryConfig?: {
    maxRetries: number
    timeout: number
  }
  status?: WebhookStatus
}

export type UpdateWebhookInput = Partial<CreateWebhookInput>

export type WebhookDelivery = {
  id: string
  webhookId: string
  eventType: WebhookEventType
  status: 'delivered' | 'failed' | 'pending'
  responseStatusCode?: number
  responseBody?: string
  retryCount: number
  createdAt: string
  deliveredAt?: string
}

export type TestWebhookResponse = {
  statusCode: number
  body: string
  success: boolean
}

/**
 * Hook to fetch all webhooks
 */
export function useWebhooks() {
  return useQuery({
    queryKey: webhooksKeys.all,
    queryFn: async () => {
      return edenGet<WebhookDefinition[]>('/admin/webhooks')
    },
  })
}

/**
 * Hook to fetch a single webhook by ID
 */
export function useWebhook(id: string) {
  return useQuery({
    queryKey: webhooksKeys.detail(id),
    queryFn: async () => {
      return edenGet<WebhookDefinition>(`/admin/webhooks/${id}`)
    },
    enabled: !!id,
  })
}

/**
 * Hook to create a new webhook
 */
export function useCreateWebhook() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: CreateWebhookInput) => {
      return edenPost<WebhookDefinition>('/admin/webhooks', input)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}

/**
 * Hook to update an existing webhook
 */
export function useUpdateWebhook() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: UpdateWebhookInput }) => {
      return edenPut<WebhookDefinition>(`/admin/webhooks/${id}`, input)
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
      queryClient.invalidateQueries({ queryKey: webhooksKeys.detail(data.id) })
    },
  })
}

/**
 * Hook to delete a webhook
 */
export function useDeleteWebhook() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      await edenDelete(`/admin/webhooks/${id}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}

/**
 * Hook to test webhook delivery
 */
export function useTestWebhook() {
  return useMutation({
    mutationFn: async (id: string) => {
      return edenPost<TestWebhookResponse>(`/admin/webhooks/${id}/test`, {})
    },
  })
}

/**
 * Hook to fetch webhook delivery logs
 */
export function useWebhookDeliveries(webhookId: string) {
  return useQuery({
    queryKey: webhooksKeys.deliveries(webhookId),
    queryFn: async () => {
      return edenGet<WebhookDelivery[]>(`/admin/webhooks/${webhookId}/deliveries`)
    },
    enabled: !!webhookId,
  })
}
