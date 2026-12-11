import { useMutation, useQuery } from '@tanstack/react-query'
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
import { currentTenantQueryKey } from '@/lib/tenant-query-key'

/**
 * Query key factory for webhooks (tenant-scoped).
 * `all` is a getter so the active tenant is read at call time, not module load.
 */
export const webhooksKeys = {
  get all() {
    return currentTenantQueryKey('webhooks')
  },
  detail: (id: string) => currentTenantQueryKey('webhooks', id),
  deliveries: (webhookId: string) => currentTenantQueryKey('webhooks', webhookId, 'deliveries'),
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
  /**
   * Set when the write was only accepted into the local offline queue (or an
   * optimistic row still waiting on the server). A result marked pendingSync
   * is NOT a confirmed server write and must never be announced as one.
   */
  pendingSync?: boolean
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

export type TestWebhookResponse = {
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
    pendingSync: true,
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

/**
 * Hook to fetch all webhooks
 */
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

/**
 * Hook to fetch a single webhook by ID
 */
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

/**
 * Hook to create a new webhook
 */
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
    onMutationSuccess: (queryClient, data) => {
      // Queued (unconfirmed) writes must keep the pending row visible instead
      // of refetching the server list, which would silently drop it.
      if (data.pendingSync) return
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
    },
  })
}

/**
 * Hook to update an existing webhook
 */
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
        pendingSync: true,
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
        webhook.id === id
          ? { ...webhook, ...input, updatedAt: new Date().toISOString(), pendingSync: true }
          : webhook
      )
      patchDetail(queryClient, webhooksKeys.detail(id), (detail: WebhookDefinition) => ({
        ...detail,
        ...input,
        updatedAt: new Date().toISOString(),
        pendingSync: true,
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
      if (data.pendingSync) return
      queryClient.invalidateQueries({ queryKey: webhooksKeys.all })
      queryClient.invalidateQueries({ queryKey: webhooksKeys.detail(data.id) })
    },
  })
}

/**
 * Hook to delete a webhook
 */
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

/**
 * Hook to test webhook delivery
 */
export function useTestWebhook() {
  return useMutation({
    mutationFn: async (id: string) => {
      const result = await edenPost<ServerTestWebhookResponse>(`/admin/webhooks/${id}/test`, {})
      return { statusCode: result.status, body: result.body, success: result.success }
    },
  })
}

/**
 * Hook to fetch webhook delivery logs
 */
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
