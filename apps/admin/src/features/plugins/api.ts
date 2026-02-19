import { useQuery } from '@tanstack/react-query'
import { edenGet } from '@/lib/eden-client'

export type PluginMetadata = {
  name: string
  enabled: boolean
  hooks: string[]
  aiTools: string[]
  routes: string[]
  status: 'loaded' | 'blocked' | 'disabled'
  sandbox: 'trusted_catalog'
  reason?: string
}

export const pluginsKeys = {
  all: ['plugins'] as const,
}

export function usePlugins() {
  return useQuery({
    queryKey: pluginsKeys.all,
    queryFn: async () => edenGet<PluginMetadata[]>('/admin/plugins'),
  })
}
