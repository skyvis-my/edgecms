import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  appendListItem,
  filterListItems,
  mapListItems,
  patchDetail,
  restoreQuerySnapshot,
  snapshotDetailQuery,
  snapshotListQuery,
} from '@/features/sync/query-cache-optimistic'
import { type OfflineMutationDescriptor, useOfflineMutation } from '@/features/sync/use-offline-mutation'
import { edenDelete, edenGet, edenPost, edenPut } from '@/lib/eden-client'

export const webhooksKeys = {
  all: ['webhooks'] as const,
  detail: (id: string) => ['webhooks', id] as const,
  deliveries: (webhookId: string) => ['webhooks', webhookId, 'deliveries'] as const,
}

export type WebhookEventType =
  | 'entry.created'
  | 'entry.updated'
  | 'entry.deleted'
  | 'entry.published'
  | 'entry.unpublished'
  | 'entry.scheduled'
  | 'entry.schedule_cancelled'
  | 'relation.linked'
  | 'relation.unlinked'
  | 'collection.created'
  | 'collection.updated'
  | 'collection.deleted'
  | 'entry.bulk_updated'
  | 'tenant.created'
  | 'tenant.activated'
  | 'tenant.suspended'
  | 'tenant.deleted'
  | 'tenant.limit_reached'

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

type CreateWebhookInput = {
  url: string
  events: WebhookEventType[]
  customHeaders?: Record<string, string>
  retryConfig?: {
    maxRetries: number
    timeout: number
  }
  status?: WebhookStatus
}

type UpdateWebhookInput = Partial<CreateWebhookInput>

/**
 * Wire shapes vs admin shapes.
 *
 * The server speaks {headers, enabled, retryMaxRetries, retryTimeout(seconds)}
 * and redacts `secret` outside create responses; the admin UI historically
 * sent {customHeaders, status, retryConfig{maxRetries, timeout(ms)}} — which
 * the server schema strips field-by-field, so user-set headers/retry policy
 * silently never applied and a webhook disabled in the UI stayed enabled.
 * These mappers are the single boundary translation in both directions.
 * Server bounds mirrored here: retryMaxRetries 1..5, retryTimeout 5..120s.
 */
type ServerWebhookRow = {
  id: string
  url: string
  events?: WebhookEventType[]
  headers?: Record<string, string> | null
  secret?: string
  enabled?: boolean
  retryMaxRetries?: number
  retryTimeout?: number
  createdAt?: string
  updatedAt?: string
}

type ServerWebhookInput = {
  url?: string
  events?: WebhookEventType[]
  headers?: Record<string, string>
  enabled?: boolean
  retryMaxRetries?: number
  retryTimeout?: number
}

export function toWebhookDefinition(row: ServerWebhookRow): WebhookDefinition {
  return {
    id: row.id,
    url: row.url,
    events: row.events ?? [],
    customHeaders: row.headers ?? {},
    // Redacted by the server outside create responses; '' keeps the form's
    // controlled input and copy guard (`if (webhook?.secret)`) honest.
    secret: row.secret ?? '',
    retryConfig: {
      maxRetries: row.retryMaxRetries ?? 3,
      timeout: (row.retryTimeout ?? 30) * 1000,
    },
    status: row.enabled === false ? 'disabled' : 'enabled',
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
  }
}

export function toServerWebhookInput(
  input: CreateWebhookInput | UpdateWebhookInput
): ServerWebhookInput {
  const body: ServerWebhookInput = {}
  if (input.url !== undefined) body.url = input.url
  if (input.events !== undefined) body.events = input.events
  if (input.customHeaders !== undefined) body.headers = input.customHeaders
  if (input.status !== undefined) body.enabled = input.status === 'enabled'
  if (input.retryConfig !== undefined) {
    body.retryMaxRetries = Math.min(5, Math.max(1, Math.trunc(input.retryConfig.maxRetries)))
    body.retryTimeout = Math.min(120, Math.max(5, Math.round(input.retryConfig.timeout / 1000)))
  }
  return body
}

type ServerWebhookDeliveryRow = {
  id: string
  webhookId: string
  eventType: string
  status?: string
  attempts?: number
  responseStatus?: number | null
  responseBody?: string | null
  lastAttemptAt?: string | null
  createdAt?: string
}

export function toWebhookDelivery(row: ServerWebhookDeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    webhookId: row.webhookId,
    eventType: row.eventType as WebhookEventType,
    status:
      row.status === 'delivered' || row.status === 'failed' ? row.status : 'pending',
    responseStatusCode: row.responseStatus ?? undefined,
    responseBody: row.responseBody ?? undefined,
    retryCount: row.attempts ?? 0,
    createdAt: row.createdAt ?? '',
    deliveredAt:
      row.status === 'delivered' ? (row.lastAttemptAt ?? undefined) : undefined,
  }
}

type ServerTestWebhookResponse = {
  status: number
  body: string
  success: boolean
}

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

type TestWebhookResponse = {
  statusCode: number
  body: string
  success: boolean
}

function buildOptimisticWebhook(input: CreateWebhookInput): WebhookDefinition {
  const now = new Date().toISOString()
  return {
    id: `offline-${crypto.randomUUID()}`,
    url: input.url,
    events: input.events,
    customHeaders: input.customHeaders ?? {},
    secret: '',
    retryConfig: input.retryConfig ?? { maxRetries: 3, timeout: 5000 },
    status: input.status ?? 'enabled',
    createdAt: now,
    updatedAt: now,
  }
}

const createWebhookDescriptor: OfflineMutationDescriptor<CreateWebhookInput> = {
  method: 'POST',
  path: () => '/admin/webhooks',
  body: (input) => toServerWebhookInput(input),
}

const updateWebhookDescriptor: OfflineMutationDescriptor<{
  id: string
  input: UpdateWebhookInput
}> = {
  method: 'PUT',
  path: ({ id }) => `/admin/webhooks/${id}`,
  body: ({ input }) => toServerWebhookInput(input),
}

const deleteWebhookDescriptor: OfflineMutationDescriptor<string> = {
  method: 'DELETE',
  path: (id) => `/admin/webhooks/${id}`,
}

export function useWebhooks() {
  return useQuery({
    queryKey: webhooksKeys.all,
    queryFn: async ({ signal }) => {
      const rows = await edenGet<ServerWebhookRow[]>('/admin/webhooks', { signal })
      return rows.map(toWebhookDefinition)
    },
    staleTime: 5 * 60 * 1000,
  })
}

export function useWebhook(id: string) {
  return useQuery({
    queryKey: webhooksKeys.detail(id),
    queryFn: async ({ signal }) => {
      const row = await edenGet<ServerWebhookRow>(`/admin/webhooks/${id}`, { signal })
      return toWebhookDefinition(row)
    },
    enabled: !!id,
    staleTime: 5 * 60 * 1000,
  })
}

export function useCreateWebhook() {
  return useOfflineMutation<
    WebhookDefinition,
    CreateWebhookInput,
    { previousWebhooks: WebhookDefinition[] }
  >({
    descriptor: createWebhookDescriptor,
    runOnline: async (input) =>
      toWebhookDefinition(
        await edenPost<ServerWebhookRow>('/admin/webhooks', toServerWebhookInput(input))
      ),
    buildOfflineResult: (_queryClient, input) => buildOptimisticWebhook(input),
    onMutateOptimistic: async (queryClient, input) => {
      const previousWebhooks = await snapshotListQuery<WebhookDefinition>(
        queryClient,
        webhooksKeys.all
      )
      appendListItem(queryClient, webhooksKeys.all, buildOptimisticWebhook(input))
      return { previousWebhooks }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousWebhooks) {
        restoreQuerySnapshot(queryClient, webhooksKeys.all, context.previousWebhooks)
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}

export function useUpdateWebhook() {
  return useOfflineMutation<
    WebhookDefinition,
    { id: string; input: UpdateWebhookInput },
    { previousWebhooks: WebhookDefinition[]; previousDetail: WebhookDefinition | null; id: string }
  >({
    descriptor: updateWebhookDescriptor,
    runOnline: async ({ id, input }) =>
      toWebhookDefinition(
        await edenPut<ServerWebhookRow>(`/admin/webhooks/${id}`, toServerWebhookInput(input))
      ),
    buildOfflineResult: (queryClient, { id, input }) => {
      const cached = queryClient.getQueryData<WebhookDefinition>(webhooksKeys.detail(id))
      return {
        ...(cached ?? buildOptimisticWebhook({ url: '', events: [] })),
        ...input,
        id,
        updatedAt: new Date().toISOString(),
      } as WebhookDefinition
    },
    onMutateOptimistic: async (queryClient, { id, input }) => {
      const previousWebhooks = await snapshotListQuery<WebhookDefinition>(
        queryClient,
        webhooksKeys.all
      )
      const previousDetail = await snapshotDetailQuery<WebhookDefinition>(
        queryClient,
        webhooksKeys.detail(id)
      )

      mapListItems(queryClient, webhooksKeys.all, (webhook: WebhookDefinition) =>
        webhook.id === id ? { ...webhook, ...input, updatedAt: new Date().toISOString() } : webhook
      )
      patchDetail(queryClient, webhooksKeys.detail(id), (detail: WebhookDefinition) => ({
        ...detail,
        ...input,
        updatedAt: new Date().toISOString(),
      }))

      return { previousWebhooks, previousDetail, id }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousWebhooks) {
        restoreQuerySnapshot(queryClient, webhooksKeys.all, context.previousWebhooks)
      }
      if (context?.id && context.previousDetail) {
        restoreQuerySnapshot(queryClient, webhooksKeys.detail(context.id), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, data) => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
      queryClient.invalidateQueries({ queryKey: webhooksKeys.detail(data.id) })
    },
  })
}

export function useDeleteWebhook() {
  return useOfflineMutation<void, string, { previousWebhooks: WebhookDefinition[] }>({
    descriptor: deleteWebhookDescriptor,
    runOnline: (id) => edenDelete(`/admin/webhooks/${id}`),
    buildOfflineResult: () => undefined,
    onMutateOptimistic: async (queryClient, id) => {
      const previousWebhooks = await snapshotListQuery<WebhookDefinition>(
        queryClient,
        webhooksKeys.all
      )
      filterListItems(
        queryClient,
        webhooksKeys.all,
        (webhook: WebhookDefinition) => webhook.id !== id
      )
      return { previousWebhooks }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousWebhooks) {
        restoreQuerySnapshot(queryClient, webhooksKeys.all, context.previousWebhooks)
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}

export function useTestWebhook() {
  return useMutation({
    mutationFn: async (id: string): Promise<TestWebhookResponse> => {
      const result = await edenPost<ServerTestWebhookResponse>(`/admin/webhooks/${id}/test`, {})
      return { statusCode: result.status, body: result.body, success: result.success }
    },
  })
}

export function useWebhookDeliveries(webhookId: string) {
  return useQuery({
    queryKey: webhooksKeys.deliveries(webhookId),
    queryFn: async ({ signal }) => {
      // Ticket 9: the API returns a paginated object ({ deliveries, total }),
      // not a bare array — mapping the envelope itself crashed the log view.
      const payload = await edenGet<{ deliveries: ServerWebhookDeliveryRow[]; total: number }>(
        `/admin/webhooks/${webhookId}/deliveries`,
        { signal }
      )
      return payload.deliveries.map(toWebhookDelivery)
    },
    enabled: !!webhookId,
    staleTime: 60 * 1000,
  })
}

export type RedriveDeadDeliveriesResult = {
  redriven: number
  failed: number
}

/**
 * Hook to redrive dead-lettered deliveries (oldest batch first). MAIN parity.
 * Invalidates the delivery log so redriven work reappears as fresh attempts.
 */
export function useRedriveDeadDeliveries(webhookId?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () =>
      edenPost<RedriveDeadDeliveriesResult>('/admin/webhooks/dead-letter/redrive', {
        limit: 50,
      }),
    onSuccess: () => {
      if (webhookId) {
        queryClient.invalidateQueries({ queryKey: webhooksKeys.deliveries(webhookId) })
      }
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}
