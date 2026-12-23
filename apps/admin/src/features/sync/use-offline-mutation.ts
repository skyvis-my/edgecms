import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { handleServerError } from '@/lib/handle-server-error'
import { readCachedSession } from '@/lib/session-fetch'
import { commandScopeForTenant } from './command-scope'
import type { OfflineHttpMethod } from './offline-http-queue'

// The sync engine (Dexie/local-db) is loaded lazily inside the mutation
// paths below: this hook is imported by feature api modules that route
// shells pull into the entry chunk, and a static import here puts the
// whole Dexie stack into the initial preload.

export type OfflineMutationDescriptor<TVariables> = {
  method: OfflineHttpMethod
  path: (variables: TVariables) => string
  body?: (variables: TVariables) => unknown
}

function buildOfflineMutationRequest<TVariables>(
  descriptor: OfflineMutationDescriptor<TVariables>,
  variables: TVariables
): {
  method: OfflineHttpMethod
  path: string
  body?: unknown
} {
  return {
    method: descriptor.method,
    path: descriptor.path(variables),
    body: descriptor.body?.(variables),
  }
}

async function enqueueHttpMutationCommand(
  request: {
    method: string
    path: string
    body?: unknown
    idempotencyKey?: string
  },
  // Ticket 7: scope captured when the mutation STARTED, not when its failure
  // lands — a tenant switch during the in-flight request must not re-home
  // the queued replay under the new tenant.
  capturedScope?: string,
  // R35 P2-11: owner captured at mutation start.
  capturedOwnerId?: string
): Promise<void> {
  const [{ db }, { useSyncStore }, { resolveCurrentQueueOwnerId }] = await Promise.all([
    import('./local-db'),
    import('./sync-store'),
    import('./queue-command'),
  ])
  await db.commandQueue.add({
    envelope: {
      type: 'httpMutation',
      payload: {
        method: request.method,
        path: request.path,
        body: request.body,
        // R34 P2-4: first-attempt key persisted for replay dedup.
        ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
      },
      actor: { userId: 'local', source: 'admin' },
      timestamp: new Date().toISOString(),
    },
    tenantSlug: capturedScope ?? commandScopeForTenant(getCurrentTenantSlug()),
    ownerUserId: capturedOwnerId ?? (await resolveCurrentQueueOwnerId()),
    status: 'pending',
    createdAt: new Date().toISOString(),
  })

  const store = useSyncStore.getState()
  await store.refreshCounts()
}

type OfflineMutationConfig<TData, TVariables, TContext> = {
  descriptor: OfflineMutationDescriptor<TVariables>
  runOnline: (variables: TVariables) => Promise<TData>
  buildOfflineResult: (queryClient: QueryClient, variables: TVariables) => TData
  onMutateOptimistic?: (
    queryClient: QueryClient,
    variables: TVariables
  ) => Promise<TContext> | TContext
  onRollbackOptimistic?: (
    queryClient: QueryClient,
    context: TContext | undefined,
    variables: TVariables
  ) => Promise<void> | void
  onMutationSuccess?: (
    queryClient: QueryClient,
    data: TData,
    variables: TVariables
  ) => Promise<void> | void
  onMutationError?: (error: Error, variables: TVariables) => Promise<void> | void
}

export function useOfflineMutation<TData, TVariables, TContext = unknown>(
  config: OfflineMutationConfig<TData, TVariables, TContext>
) {
  const queryClient = useQueryClient()

  return useMutation<TData, Error, TVariables, TContext | undefined>({
    mutationFn: async (variables) => {
      const capturedScope = commandScopeForTenant(getCurrentTenantSlug())
      const capturedOwnerIdRaw = readCachedSession()?.user?.id
      const capturedOwnerId =
        typeof capturedOwnerIdRaw === 'string' && capturedOwnerIdRaw.length > 0
          ? capturedOwnerIdRaw
          : undefined
      const request = buildOfflineMutationRequest(config.descriptor, variables)

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueHttpMutationCommand(
          { ...request, idempotencyKey: crypto.randomUUID() },
          capturedScope,
          capturedOwnerId
        )
        return config.buildOfflineResult(queryClient, variables)
      }

      try {
        return await config.runOnline(variables)
      } catch (error) {
        const { canQueueOfflineMutation } = await import('./offline-http-queue')
        if (!canQueueOfflineMutation(error)) {
          throw error
        }
        // R34 P2-4: reuse the first-attempt key eden-client stashed on the
        // thrown error (server may have committed before the response loss).
        const stashedKey =
          error && typeof error === 'object'
            ? (error as { idempotencyKey?: string }).idempotencyKey
            : undefined
        await enqueueHttpMutationCommand(
          { ...request, idempotencyKey: stashedKey ?? crypto.randomUUID() },
          capturedScope,
          capturedOwnerId
        )
        return config.buildOfflineResult(queryClient, variables)
      }
    },
    onMutate: (variables) => config.onMutateOptimistic?.(queryClient, variables),
    onError: async (error, variables, context) => {
      await config.onRollbackOptimistic?.(queryClient, context, variables)
      await config.onMutationError?.(error, variables)
      // R35 P2-28a: a mutation-level onError REPLACES the global
      // mutations.onError (handleServerError toast) — surface here or
      // failures are silent unless the caller catches mutateAsync.
      handleServerError(error)
    },
    onSuccess: (data, variables) => config.onMutationSuccess?.(queryClient, data, variables),
  })
}
