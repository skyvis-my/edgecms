import type { QueryClient } from '@tanstack/react-query'

/**
 * Registry for the app-level QueryClient.
 *
 * `main.tsx` registers the client it creates; non-React modules
 * (tenant switch in `eden-client.ts`, sign-out in `auth-client.ts`) use
 * `clearQueryCache()` to drop all cached data without importing React or
 * creating import cycles with the router/query error handlers.
 */
let activeQueryClient: QueryClient | null = null

export function registerQueryClient(client: QueryClient): void {
  activeQueryClient = client
}

export function getRegisteredQueryClient(): QueryClient | null {
  return activeQueryClient
}

/**
 * Drop every cached query (and cancel in-flight fetches). Called on tenant
 * switch and on sign-out so the previous tenant/user's data is never shown.
 */
export function clearQueryCache(): void {
  activeQueryClient?.clear()
}