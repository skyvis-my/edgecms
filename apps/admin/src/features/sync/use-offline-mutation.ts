import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query'
import { canQueueOfflineMutation, enqueueOfflineHttpMutation } from './offline-http-queue'
import {
  buildOfflineMutationRequest,
  type OfflineMutationDescriptor,
} from './offline-mutation-descriptors'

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
      const request = buildOfflineMutationRequest(config.descriptor, variables)

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueOfflineHttpMutation(request)
        return config.buildOfflineResult(queryClient, variables)
      }

      try {
        return await config.runOnline(variables)
      } catch (error) {
        if (!canQueueOfflineMutation(error)) {
          throw error
        }
        await enqueueOfflineHttpMutation(request)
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
