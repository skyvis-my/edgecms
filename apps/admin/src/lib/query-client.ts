import type { QueryClient } from '@tanstack/react-query'

/**
 * Registry for the app-level QueryClient.
 *
 * `main.tsx` registers the client it creates; non-React modules
 * (tenant switch in `eden-client.ts`, sign-out in `auth-client.ts`) use
 * `clearQueryCache()` to evict cached data without importing React or
 * creating import cycles with the router/query error handlers.
 */
let activeQueryClient: QueryClient | null = null

let currentActor: string | undefined

// Some global queries, including the fleet, have a shared key.
export function bindQueryActor(id: unknown, role: unknown): void {
  const next = JSON.stringify([id, role])
  if (currentActor !== undefined && currentActor !== next) clearQueryCache()
  currentActor = next
}

export function registerQueryClient(client: QueryClient): void {
  activeQueryClient = client
}

export function getRegisteredQueryClient(): QueryClient | null {
  return activeQueryClient
}

// Logout and cross-tab changes always purge everything. On local navigation
// keep only explicitly opted-in, fresh, scope-keyed Home data. Never retain
// pending requests, failed refreshes, denials, drafts or mutation state.
export function clearQueryCache(reason?: 'workspace-switch'): void {
  const client = activeQueryClient
  if (!client) return
  if (reason !== 'workspace-switch') {
    client.clear()
    return
  }
  const now = Date.now()
  client.removeQueries({
    predicate: ({ meta, state }) => {
      const ttl = meta?.dashboardReuseMs
      const age = now - state.dataUpdatedAt
      return typeof ttl !== 'number' || age < 0 || age >= ttl ||
        state.status !== 'success' || state.fetchStatus !== 'idle' ||
        state.isInvalidated || state.data == null
    },
  })
  client.getMutationCache().clear()
}

// One edit may affect both a workspace and the all-workspace aggregate.
// Mark inactive summaries stale without fetching off-screen workspaces.
export function invalidateDashboardAfterWrite(path: string): void {
  if (!/^\/(?:tenants\/[^/]+\/)?admin\/(entries|assets|collections|webhooks|tenants|commands|publishing)(?:[/?]|$)/.test(path)) return
  if (/\/search(?:\?|$)/.test(path)) return
  void activeQueryClient?.invalidateQueries({
    predicate: (query) => query.meta?.dashboardSummary === true,
  })
}
