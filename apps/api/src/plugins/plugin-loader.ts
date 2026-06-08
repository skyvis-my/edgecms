import { Elysia } from 'elysia'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { PluginHook } from './plugin-hooks'
import { type HookName } from './plugin-registry'
import { pluginRegistry } from './plugin-registry'
import {
  type AnyElysia,
  getTrustedPluginDefinition,
  type TrustedPluginAiTool,
  type TrustedPluginAdminMenuItem,
  type TrustedPluginDefinition,
  type TrustedPluginFieldType,
  type TrustedPluginMetadata,
  type TrustedPluginRouteFactory,
} from './trusted-plugin-catalog'

export type PluginManifest = {
  name: string
  enabled?: boolean
  hooks?: Partial<Record<HookName, PluginHook>>
}

type PluginConfigEntry = {
  name: string
  enabled?: boolean
}

type PluginLoadOptions = {
  kv?: KVNamespace
}

export type LoadedPluginMetadata = {
  name: string
  enabled: boolean
  hooks: HookName[]
  aiTools: string[]
  routes: string[]
  adminRoutes: string[]
  publicRoutes: string[]
  status: 'loaded' | 'blocked' | 'disabled'
  sandbox: 'trusted_catalog'
  metadata?: TrustedPluginMetadata
  adminMenu: TrustedPluginAdminMenuItem[]
  reason?: string
}

let loadedPlugins: LoadedPluginMetadata[] = []
let loadedPluginAiTools: TrustedPluginAiTool[] = []
let loadedPluginFields: TrustedPluginFieldType[] = []
let loadedPluginRoutes: Array<{
  pluginName: string
  routeName: string
  createRoute: TrustedPluginRouteFactory
}> = []

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested)
  }
  return Object.freeze(value)
}

function cloneForSandbox<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

function sanitizeToolCommands(raw: unknown): Array<{
  type: CommandEnvelope['type']
  payload: Record<string, unknown>
}> {
  if (!Array.isArray(raw)) return []
  const sanitized: Array<{
    type: CommandEnvelope['type']
    payload: Record<string, unknown>
  }> = []
  for (const command of raw) {
    if (!command || typeof command !== 'object') continue
    const typed = command as { type?: unknown; payload?: unknown }
    if (typeof typed.type !== 'string' || typed.type.length === 0) continue
    if (!typed.payload || typeof typed.payload !== 'object' || Array.isArray(typed.payload)) continue
    sanitized.push({
      type: typed.type as CommandEnvelope['type'],
      payload: typed.payload as Record<string, unknown>,
    })
  }
  return sanitized.slice(0, 20)
}

function getRoutePaths(routeApp: AnyElysia): string[] {
  const history =
    (routeApp as unknown as {
      router?: { history?: Array<{ path?: unknown }> }
    }).router?.history ?? []
  return history
    .map((route) => route.path)
    .filter((path): path is string => typeof path === 'string')
}

type PluginRouteKind = 'admin' | 'public'

function getSandboxedPluginRouteKind(pluginName: string, path: string): PluginRouteKind | undefined {
  if (path === `/api/admin/plugins/${pluginName}`) return 'admin'
  if (path.startsWith(`/api/admin/plugins/${pluginName}/`)) return 'admin'
  return undefined
}

function isSafeAdminMenuPath(pluginName: string, path: string): boolean {
  if (!path.startsWith('/')) return false
  if (path.startsWith('//')) return false
  if (path.includes('://')) return false
  return path.startsWith('/settings') || path.startsWith(`/plugins/${pluginName}`)
}

function getTrustedAdminMenu(
  pluginName: string,
  trustedPlugin: TrustedPluginDefinition | undefined
): { adminMenu: TrustedPluginAdminMenuItem[]; blockedAdminMenuLabels: string[] } {
  const adminMenu: TrustedPluginAdminMenuItem[] = []
  const blockedAdminMenuLabels: string[] = []

  for (const item of trustedPlugin?.adminMenu ?? []) {
    if (isSafeAdminMenuPath(pluginName, item.path)) {
      adminMenu.push({ ...item })
    } else {
      blockedAdminMenuLabels.push(item.label)
    }
  }

  return { adminMenu, blockedAdminMenuLabels }
}

export function parsePluginConfig(raw: string | undefined): PluginManifest[] {
  if (!raw) return []

  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []

    return parsed
      .filter((entry): entry is PluginConfigEntry => {
        if (!entry || typeof entry !== 'object') return false
        return typeof (entry as { name?: unknown }).name === 'string'
      })
      .map((entry) => ({
        name: entry.name.trim(),
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
      }))
      .filter((entry) => entry.name.length > 0)
  } catch {
    return []
  }
}

export async function loadPlugins(
  manifests: PluginManifest[],
  registry: typeof pluginRegistry = pluginRegistry,
  trustedPluginResolver: (name: string) => TrustedPluginDefinition | undefined =
    getTrustedPluginDefinition,
  options: PluginLoadOptions = {}
) {
  const currentHookTimeoutMs = registry.getHookTimeoutMs()
  registry.clear()
  registry.setHookTimeoutMs(currentHookTimeoutMs)
  loadedPlugins = []
  loadedPluginAiTools = []
  loadedPluginFields = []
  loadedPluginRoutes = []
  const loadedToolNames = new Set<string>()

  for (const manifest of manifests) {
    const enabled =
      manifest.enabled !== false &&
      (options.kv ? await registry.isPluginEnabled(options.kv, manifest.name) : true)
    const trustedPlugin = trustedPluginResolver(manifest.name)

    if (!enabled) {
      const { adminMenu, blockedAdminMenuLabels } = getTrustedAdminMenu(
        manifest.name,
        trustedPlugin
      )
      loadedPlugins.push({
        name: manifest.name,
        enabled: false,
        hooks: trustedPlugin ? (Object.keys(trustedPlugin.hooks) as HookName[]) : [],
        aiTools: trustedPlugin?.aiTools?.map((tool) => tool.name) ?? [],
        routes: Object.keys(trustedPlugin?.routes ?? {}),
        adminRoutes: [],
        publicRoutes: [],
        status: 'disabled',
        sandbox: 'trusted_catalog',
        metadata: trustedPlugin?.metadata ? { ...trustedPlugin.metadata } : undefined,
        adminMenu,
        reason:
          blockedAdminMenuLabels.length > 0
            ? `Blocked unsafe plugin admin menu items: ${blockedAdminMenuLabels.join(', ')}`
            : undefined,
      })
      continue
    }

    if (!trustedPlugin) {
      loadedPlugins.push({
        name: manifest.name,
        enabled: true,
        hooks: [],
        aiTools: [],
        routes: [],
        adminRoutes: [],
        publicRoutes: [],
        status: 'blocked',
        sandbox: 'trusted_catalog',
        adminMenu: [],
        reason: 'Plugin is not in trusted catalog and was not loaded',
      })
      continue
    }

    for (const [hookName, hook] of Object.entries(trustedPlugin.hooks)) {
      if (!hook) continue
      registry.register(hookName as HookName, hook)
    }
    for (const aiTool of trustedPlugin.aiTools ?? []) {
      if (loadedToolNames.has(aiTool.name)) continue
      loadedPluginAiTools.push({
        ...aiTool,
        toCommands: (args) => {
          const safeArgs = deepFreeze(cloneForSandbox(args))
          const rawCommands = aiTool.toCommands(safeArgs)
          return sanitizeToolCommands(rawCommands)
        },
      })
      loadedToolNames.add(aiTool.name)
    }
    for (const field of trustedPlugin.fields ?? []) {
      loadedPluginFields.push({ ...field })
    }
    const loadedRouteNames: string[] = []
    const loadedAdminRouteNames: string[] = []
    const loadedPublicRouteNames: string[] = []
    const blockedRouteNames: string[] = []
    const { adminMenu, blockedAdminMenuLabels } = getTrustedAdminMenu(
      manifest.name,
      trustedPlugin
    )
    for (const [routeName, routeFactory] of Object.entries(trustedPlugin.routes ?? {})) {
      let routePaths: string[]
      try {
        const probeApp = routeFactory() as AnyElysia
        routePaths = getRoutePaths(probeApp)
      } catch {
        blockedRouteNames.push(routeName)
        continue
      }
      const routeKinds = routePaths.map((path) =>
        getSandboxedPluginRouteKind(manifest.name, path)
      )
      const isSandboxed =
        routeKinds.length > 0 && routeKinds.every((kind) => kind === 'admin')

      if (!isSandboxed) {
        blockedRouteNames.push(routeName)
        continue
      }

      loadedRouteNames.push(routeName)
      if (routeKinds.includes('admin')) loadedAdminRouteNames.push(routeName)
      loadedPluginRoutes.push({
        pluginName: manifest.name,
        routeName,
        createRoute: routeFactory,
      })
    }

    loadedPlugins.push({
      name: manifest.name,
      enabled: true,
      hooks: Object.keys(trustedPlugin.hooks) as HookName[],
      aiTools: trustedPlugin.aiTools?.map((tool) => tool.name) ?? [],
      routes: loadedRouteNames,
      adminRoutes: loadedAdminRouteNames,
      publicRoutes: loadedPublicRouteNames,
      status: 'loaded',
      sandbox: 'trusted_catalog',
      metadata: trustedPlugin.metadata ? { ...trustedPlugin.metadata } : undefined,
      adminMenu,
      reason:
        blockedRouteNames.length > 0 || blockedAdminMenuLabels.length > 0
          ? [
              blockedRouteNames.length > 0
                ? `Blocked unsandboxed plugin routes: ${blockedRouteNames.join(', ')}`
                : undefined,
              blockedAdminMenuLabels.length > 0
                ? `Blocked unsafe plugin admin menu items: ${blockedAdminMenuLabels.join(', ')}`
                : undefined,
            ]
              .filter(Boolean)
              .join('; ')
          : undefined,
    })
  }

  return registry
}

export async function reloadConfiguredPlugins(
  rawConfig: string | undefined,
  registry: typeof pluginRegistry = pluginRegistry,
  options: PluginLoadOptions = {}
) {
  return loadPlugins(parsePluginConfig(rawConfig), registry, getTrustedPluginDefinition, options)
}

export function getLoadedPlugins(): LoadedPluginMetadata[] {
  return loadedPlugins.map((plugin) => ({
    name: plugin.name,
    enabled: plugin.enabled,
    hooks: [...plugin.hooks],
    aiTools: [...plugin.aiTools],
    routes: [...plugin.routes],
    adminRoutes: [...plugin.adminRoutes],
    publicRoutes: [...plugin.publicRoutes],
    status: plugin.status,
    sandbox: plugin.sandbox,
    metadata: plugin.metadata ? { ...plugin.metadata } : undefined,
    adminMenu: plugin.adminMenu.map((item) => ({ ...item })),
    reason: plugin.reason,
  }))
}

export function getLoadedPluginAiTools(): TrustedPluginAiTool[] {
  return loadedPluginAiTools.map((tool) => ({ ...tool }))
}

export function getLoadedPluginFields(): TrustedPluginFieldType[] {
  return loadedPluginFields.map((field) => ({ ...field }))
}

export function createLoadedPluginRoutesController(): AnyElysia {
  const app = new Elysia() as AnyElysia
  for (const routeFactory of loadedPluginRoutes) {
    app.use(routeFactory.createRoute() as AnyElysia)
  }
  return app
}
