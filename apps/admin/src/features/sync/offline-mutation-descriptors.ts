import type { OfflineHttpMethod } from './offline-http-queue'

export type OfflineMutationDescriptor<TVariables> = {
  method: OfflineHttpMethod
  path: (variables: TVariables) => string
  body?: (variables: TVariables) => unknown
}

export function buildOfflineMutationRequest<TVariables>(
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
