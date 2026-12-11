import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query'
import { getCurrentTenantSlug } from '@/lib/tenant-storage'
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
  },
  // Ticket 7: scope captured when the mutation STARTED, not when its failure
  // lands — a tenant switch during the in-flight request must not re-home
  // the queued replay under the new tenant.
  capturedScope?: string
): Promise<void> {
  const [{ db }, { useSyncStore }] = await Promise.all([
    import('./local-db'),
    import('./sync-store'),
  ])
  await db.commandQueue.add({
    envelope: {
      type: 'httpMutation',
      payload: {
        method: request.method,
        path: request.path,
        body: request.body,
      },
      actor: { userId: 'local', source: 'admin' },
      timestamp: new Date().toISOString(),
    },
    tenantSlug: capturedScope ?? commandScopeForTenant(getCurrentTenantSlug()),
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
      const request = buildOfflineMutationRequest(config.descriptor, variables)

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueHttpMutationCommand(request, capturedScope)
        return config.buildOfflineResult(queryClient, variables)
      }

      try {
        return await config.runOnline(variables)
      } catch (error) {
        const { canQueueOfflineMutation } = await import('./offline-http-queue')
        if (!canQueueOfflineMutation(error)) {
          throw error
        }
        await enqueueHttpMutationCommand(request, capturedScope)
        return config.buildOfflineResult(queryClient, variables)
      }
    },
    onMutate: (variables) => config.onMutateOptimistic?.(queryClient, variables),
    onError: async (error, variables, context) => {
      await config.onRollbackOptimistic?.(queryClient, context, variables)
      await config.onMutationError?.(error, variables)
    },
    onSuccess: (data, variables) => config.onMutationSuccess?.(queryClient, data, variables),
  })
}
