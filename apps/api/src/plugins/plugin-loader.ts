import { Elysia } from 'elysia'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import {
  type HookName,
  type PluginRegistry,
  pluginRegistry,
} from './plugin-registry'
import {
  type AnyElysia,
  getTrustedPluginDefinition,
  type TrustedPluginAiTool,
  type TrustedPluginAdminMenuItem,
  type TrustedPluginDefinition,
  type TrustedPluginFieldType,
  type TrustedPluginRouteFactory,
} from './trusted-plugin-catalog'

import {
  PLUGIN_SDK_VERSION,
  type PluginAdmissionRejectionCode,
  type PluginCapability,
  type PluginManifest,
} from '@edgecms/plugin-sdk'
import { API_VERSION } from '@/version'
import {
  VALID_PLUGIN_CAPABILITIES,
  validatePluginCapabilities,
  UntrustedPluginSandboxAdapter,
  PluginCapabilityError,
  type SandboxedPluginExecutionScope,
  type UntrustedPluginSandboxOptions,
} from './worker-loader'

export {
  PLUGIN_SDK_VERSION,
  VALID_PLUGIN_CAPABILITIES,
  validatePluginCapabilities,
  UntrustedPluginSandboxAdapter,
  PluginCapabilityError,
}
export type {
  PluginAdmissionRejectionCode,
  PluginCapability,
  PluginManifest,
  SandboxedPluginExecutionScope,
  UntrustedPluginSandboxOptions,
}

type PluginConfigEntry = {
  name: string
  enabled?: boolean
}

type PluginLoadOptions = {
  kv?: KVNamespace
}

import type {
  LoadedPluginMetadata,
  LoadedPluginSandbox,
  LoadedPluginStatus,
} from '@edgecms/plugin-sdk'

export type {
  LoadedPluginMetadata,
  LoadedPluginSandbox,
  LoadedPluginStatus,
}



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
  const routes = (routeApp as unknown as { routes?: Array<{ path?: unknown }> }).routes
  if (Array.isArray(routes)) {
    return routes
      .map((route) => route.path)
      .filter((path): path is string => typeof path === 'string')
  }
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

function parseSemver(v: string): [number, number, number] | null {
  const parts = v.trim().replace(/^[\^~>=<]+/, '').split('.').map(Number)
  if (parts.length < 3 || parts.some(n => Number.isNaN(n))) return null
  return [parts[0]!, parts[1]!, parts[2]!]
}

function isCompatibleVersion(actualVersion: string, expectedRange: string | undefined): boolean {
  if (!expectedRange || expectedRange === '*' || expectedRange === 'latest') return true
  const actual = parseSemver(actualVersion)
  const expected = parseSemver(expectedRange)
  if (!actual || !expected) return true
  // Match major versions for semantic compatibility
  return actual[0] === expected[0]
}

export type AdmissionFailure = {
  rejectionCode: PluginAdmissionRejectionCode
  reason: string
}

function hasCyclicDependency(
  pluginName: string,
  allManifests: PluginManifest[],
  visited: Set<string> = new Set(),
  stack: Set<string> = new Set()
): boolean {
  if (stack.has(pluginName)) return true
  if (visited.has(pluginName)) return false

  visited.add(pluginName)
  stack.add(pluginName)

  const manifest = allManifests.find((m) => m.name === pluginName)
  if (manifest?.dependencies) {
    for (const dep of manifest.dependencies) {
      if (hasCyclicDependency(dep, allManifests, visited, stack)) {
        return true
      }
    }
  }

  stack.delete(pluginName)
  return false
}

type AdmissionCheck = {
  name: string
  run: (
    manifest: PluginManifest,
    ctx: { trustedPlugin: TrustedPluginDefinition; allManifests: PluginManifest[]; activeBindings?: Record<string, unknown>; claimedRouteNames?: Set<string> }
  ) => AdmissionFailure | null
}

function checkDuplicateRouteOwnership(
  manifest: PluginManifest,
  ctx: Parameters<AdmissionCheck['run']>[1]
): AdmissionFailure | null {
  if (!ctx.claimedRouteNames || !ctx.trustedPlugin.routes) return null
  for (const routeName of Object.keys(ctx.trustedPlugin.routes)) {
    if (ctx.claimedRouteNames.has(routeName)) {
      return {
        rejectionCode: 'DUPLICATE_OWNERSHIP',
        reason: `Duplicate route ownership detected for '${routeName}'`,
      }
    }
  }
  return null
}

function checkCyclicDependencies(
  manifest: PluginManifest,
  ctx: Parameters<AdmissionCheck['run']>[1]
): AdmissionFailure | null {
  if (!manifest.dependencies || manifest.dependencies.length === 0) return null
  if (hasCyclicDependency(manifest.name, ctx.allManifests)) {
    return {
      rejectionCode: 'CYCLIC_DEPENDENCY',
      reason: `Cyclic dependency detected for plugin '${manifest.name}'`,
    }
  }
  return null
}

function checkVersionRanges(manifest: PluginManifest): AdmissionFailure | null {
  // 3. Incompatible Core
  if (manifest.coreVersionRange && !isCompatibleVersion(API_VERSION, manifest.coreVersionRange)) {
    return {
      rejectionCode: 'INCOMPATIBLE_CORE',
      reason: `Plugin requires EdgeCMS core ${manifest.coreVersionRange}, but current version is ${API_VERSION}`,
    }
  }
  // 4. Incompatible SDK
  if (
    manifest.sdkVersionRange &&
    !isCompatibleVersion(PLUGIN_SDK_VERSION, manifest.sdkVersionRange)
  ) {
    return {
      rejectionCode: 'INCOMPATIBLE_SDK',
      reason: `Plugin requires Plugin SDK ${manifest.sdkVersionRange}, but current version is ${PLUGIN_SDK_VERSION}`,
    }
  }
  return null
}

function checkMissingDependencies(
  manifest: PluginManifest,
  ctx: Parameters<AdmissionCheck['run']>[1]
): AdmissionFailure | null {
  if (!manifest.dependencies || manifest.dependencies.length === 0) return null
  const available = new Set(
    ctx.allManifests.filter((m) => m.enabled !== false).map((m) => m.name)
  )
  for (const dep of manifest.dependencies) {
    if (!available.has(dep)) {
      return {
        rejectionCode: 'MISSING_DEPENDENCY',
        reason: `Missing required plugin dependency: '${dep}'`,
      }
    }
  }
  return null
}

function checkRequiredBindings(
  manifest: PluginManifest,
  ctx: Parameters<AdmissionCheck['run']>[1]
): AdmissionFailure | null {
  if (
    !manifest.requiredBindings ||
    manifest.requiredBindings.length === 0 ||
    !ctx.activeBindings
  ) {
    return null
  }
  for (const binding of manifest.requiredBindings) {
    if (!ctx.activeBindings[binding]) {
      return {
        rejectionCode: 'MISSING_REQUIRED_BINDING',
        reason: `Missing required environment binding: '${binding}'`,
      }
    }
  }
  return null
}

function checkCapabilities(manifest: PluginManifest): AdmissionFailure | null {
  if (!manifest.capabilities || manifest.capabilities.length === 0) return null
  const { valid, invalidCapabilities } = validatePluginCapabilities(manifest.capabilities)
  if (!valid) {
    return {
      rejectionCode: 'UNAUTHORIZED_CAPABILITY',
      reason: `Plugin '${manifest.name}' requested unauthorized capabilities: ${invalidCapabilities.join(', ')}`,
    }
  }
  return null
}

const ADMISSION_CHECKS: AdmissionCheck[] = [
  // 1. Duplicate Route Ownership
  { name: 'duplicate-ownership', run: checkDuplicateRouteOwnership },
  // 2. Cyclic Dependencies
  { name: 'cyclic-dependency', run: checkCyclicDependencies },
  // 3+4. Core/SDK version compatibility
  { name: 'version-ranges', run: (m) => checkVersionRanges(m) },
  // 5. Missing Dependencies
  { name: 'missing-dependency', run: checkMissingDependencies },
  // 6. Missing Required Cloudflare Bindings
  { name: 'required-bindings', run: checkRequiredBindings },
  // 7. Unauthorized / Invalid Capabilities
  { name: 'capabilities', run: (m) => checkCapabilities(m) },
]

export function validatePluginAdmission(
  manifest: PluginManifest,
  allManifests: PluginManifest[],
  trustedPlugin: TrustedPluginDefinition | undefined,
  activeBindings?: Record<string, unknown>,
  claimedRouteNames?: Set<string>
): AdmissionFailure | null {
  if (!trustedPlugin) {
    return {
      rejectionCode: 'UNTRUSTED_CATALOG',
      reason: 'Plugin is not in trusted catalog and was not loaded',
    }
  }

  const ctx = { trustedPlugin, allManifests, activeBindings, claimedRouteNames }
  for (const check of ADMISSION_CHECKS) {
    const failure = check.run(manifest, ctx)
    if (failure) return failure
  }

  return null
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
      .map((entry) => {
        const rawEntry = entry as Record<string, unknown>
        const dependencies = Array.isArray(rawEntry.dependencies)
          ? rawEntry.dependencies.filter((d): d is string => typeof d === 'string')
          : undefined
        const requiredBindings = Array.isArray(rawEntry.requiredBindings)
          ? (rawEntry.requiredBindings.filter((b): b is 'DB' | 'CACHE' | 'MEDIA' | 'WEBHOOK_QUEUE' | 'PUBLISH_SCHEDULER' =>
              typeof b === 'string') as Array<'DB' | 'CACHE' | 'MEDIA' | 'WEBHOOK_QUEUE' | 'PUBLISH_SCHEDULER'>)
          : undefined
        const capabilities = Array.isArray(rawEntry.capabilities)
          ? (rawEntry.capabilities.filter((c): c is PluginCapability => typeof c === 'string'))
          : undefined

        return {
          name: entry.name.trim(),
          enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
          version: typeof rawEntry.version === 'string' ? rawEntry.version : undefined,
          dependencies,
          requiredBindings,
          capabilities,
          coreVersionRange: typeof rawEntry.coreVersionRange === 'string' ? rawEntry.coreVersionRange : undefined,
          sdkVersionRange: typeof rawEntry.sdkVersionRange === 'string' ? rawEntry.sdkVersionRange : undefined,
        }
      })
      .filter((entry) => entry.name.length > 0)
  } catch {
    return []
  }
}

function createDefaultRegistry(): PluginRegistry {
  const dynamicCreate = (pluginRegistry as unknown as { createRegistry?: () => PluginRegistry })?.createRegistry
  if (typeof dynamicCreate === 'function') {
    return dynamicCreate()
  }
  if (typeof pluginRegistry?.constructor === 'function') {
    try {
      return new (pluginRegistry.constructor as new () => PluginRegistry)()
    } catch {
      // fallback
    }
  }
  return pluginRegistry
}

type PluginLoadState = {
  loadedPlugins: LoadedPluginMetadata[]
  loadedPluginAiTools: TrustedPluginAiTool[]
  loadedPluginFields: TrustedPluginFieldType[]
  loadedPluginRoutes: Array<{
    pluginName: string
    routeName: string
    createRoute: TrustedPluginRouteFactory
  }>
  loadedToolNames: Set<string>
  claimedRouteNames: Set<string>
}

function resetRegistryForReload(registry: PluginRegistry): void {
  const currentHookTimeoutMs = registry.getHookTimeoutMs()
  registry.clear()
  registry.setHookTimeoutMs(currentHookTimeoutMs)
}

function isDisabledManifest(manifest: PluginManifest, enabled: boolean): boolean {
  return enabled === false || manifest.enabled === false
}

/** Build the disabled-plugin metadata row for a manifest that was not loaded. */
function buildDisabledPluginMetadata(
  manifest: PluginManifest,
  trustedPlugin: TrustedPluginDefinition | undefined
): LoadedPluginMetadata {
  const { adminMenu, blockedAdminMenuLabels } = getTrustedAdminMenu(
    manifest.name,
    trustedPlugin
  )
  return {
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
  }
}

/** Build the blocked-plugin metadata row after an admission rejection. */
function buildBlockedPluginMetadata(
  manifest: PluginManifest,
  admissionFailure: AdmissionFailure
): LoadedPluginMetadata {
  return {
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
    reason: admissionFailure.reason,
    rejectionCode: admissionFailure.rejectionCode,
  }
}

/** Register a trusted plugin's hooks, AI tools (sandboxed) and custom fields. */
function registerPluginHooksToolsAndFields(
  registry: PluginRegistry,
  state: PluginLoadState,
  trustedPlugin: TrustedPluginDefinition
): void {
  for (const [hookName, hook] of Object.entries(trustedPlugin.hooks)) {
    if (!hook) continue
    registry.register(hookName as HookName, hook)
  }
  for (const aiTool of trustedPlugin.aiTools ?? []) {
    if (state.loadedToolNames.has(aiTool.name)) continue
    state.loadedPluginAiTools.push({
      ...aiTool,
      toCommands: (args) => {
        const safeArgs = deepFreeze(cloneForSandbox(args))
        const rawCommands = aiTool.toCommands(safeArgs)
        return sanitizeToolCommands(rawCommands)
      },
    })
    state.loadedToolNames.add(aiTool.name)
  }
  for (const field of trustedPlugin.fields ?? []) {
    state.loadedPluginFields.push({ ...field })
  }
}

/**
 * Probe a trusted plugin's route factories and keep only routes sandboxed to
 * the plugin's own `/api/admin/plugins/{name}` namespace. Returns the loaded
 * route names plus the ones blocked for path violations.
 */
function collectSandboxedPluginRoutes(
  state: PluginLoadState,
  pluginName: string,
  trustedPlugin: TrustedPluginDefinition
): {
  loadedRouteNames: string[]
  loadedAdminRouteNames: string[]
  blockedRouteNames: string[]
} {
  const loadedRouteNames: string[] = []
  const loadedAdminRouteNames: string[] = []
  const blockedRouteNames: string[] = []

  for (const [routeName, routeFactory] of Object.entries(trustedPlugin.routes ?? {})) {
    let routePaths: string[]
    try {
      const probeApp = routeFactory() as AnyElysia
      routePaths = getRoutePaths(probeApp)
    } catch {
      blockedRouteNames.push(routeName)
      continue
    }

    const routeKinds = routePaths.map((path) => getSandboxedPluginRouteKind(pluginName, path))
    const isSandboxed = routeKinds.length > 0 && routeKinds.every((kind) => kind === 'admin')

    if (!isSandboxed) {
      blockedRouteNames.push(routeName)
      continue
    }

    loadedRouteNames.push(routeName)
    state.claimedRouteNames.add(routeName)
    if (routeKinds.includes('admin')) loadedAdminRouteNames.push(routeName)
    state.loadedPluginRoutes.push({
      pluginName,
      routeName,
      createRoute: routeFactory,
    })
  }

  return { loadedRouteNames, loadedAdminRouteNames, blockedRouteNames }
}

/** Build the loaded-plugin metadata row, including block-reason aggregation. */
function buildLoadedPluginMetadata(
  manifest: PluginManifest,
  trustedPlugin: TrustedPluginDefinition,
  routes: { loadedRouteNames: string[]; loadedAdminRouteNames: string[]; blockedRouteNames: string[] },
  adminMenu: TrustedPluginAdminMenuItem[],
  blockedAdminMenuLabels: string[]
): LoadedPluginMetadata {
  return {
    name: manifest.name,
    enabled: true,
    hooks: Object.keys(trustedPlugin.hooks) as HookName[],
    aiTools: trustedPlugin.aiTools?.map((tool) => tool.name) ?? [],
    routes: routes.loadedRouteNames,
    adminRoutes: routes.loadedAdminRouteNames,
    publicRoutes: [],
    status: 'loaded',
    sandbox: 'trusted_catalog',
    metadata: trustedPlugin.metadata ? { ...trustedPlugin.metadata } : undefined,
    adminMenu,
    reason:
      routes.blockedRouteNames.length > 0 || blockedAdminMenuLabels.length > 0
        ? [
            routes.blockedRouteNames.length > 0
              ? `Blocked unsandboxed plugin routes: ${routes.blockedRouteNames.join(', ')}`
              : undefined,
            blockedAdminMenuLabels.length > 0
              ? `Blocked unsafe plugin admin menu items: ${blockedAdminMenuLabels.join(', ')}`
              : undefined,
          ]
            .filter(Boolean)
            .join('; ')
        : undefined,
  }
}

export class PluginRuntime {
  public readonly registry: PluginRegistry
  private loadedPlugins: LoadedPluginMetadata[] = []
  private loadedPluginAiTools: TrustedPluginAiTool[] = []
  private loadedPluginFields: TrustedPluginFieldType[] = []
  private loadedPluginRoutes: Array<{
    pluginName: string
    routeName: string
    createRoute: TrustedPluginRouteFactory
  }> = []

  constructor(registry: PluginRegistry = createDefaultRegistry()) {
    this.registry = registry
    registryRuntimeMap.set(this.registry, this)
  }

  private loadState(): PluginLoadState {
    return {
      loadedPlugins: this.loadedPlugins,
      loadedPluginAiTools: this.loadedPluginAiTools,
      loadedPluginFields: this.loadedPluginFields,
      loadedPluginRoutes: this.loadedPluginRoutes,
      loadedToolNames: new Set<string>(),
      claimedRouteNames: new Set<string>(),
    }
  }

  getLoadedPlugins(): LoadedPluginMetadata[] {
    return this.loadedPlugins.map((plugin) => {
      const entry: LoadedPluginMetadata = {
        name: plugin.name,
        enabled: plugin.enabled,
        hooks: [...plugin.hooks],
        aiTools: [...plugin.aiTools],
        routes: [...plugin.routes],
        adminRoutes: [...plugin.adminRoutes],
        publicRoutes: [...plugin.publicRoutes],
        status: plugin.status,
        sandbox: plugin.sandbox,
        adminMenu: plugin.adminMenu.map((item) => ({ ...item })),
      }
      if (plugin.metadata !== undefined) {
        entry.metadata = { ...plugin.metadata }
      }
      if (plugin.reason !== undefined) {
        entry.reason = plugin.reason
      }
      if (plugin.rejectionCode !== undefined) {
        entry.rejectionCode = plugin.rejectionCode
      }
      return entry
    })
  }

  getLoadedPluginAiTools(): TrustedPluginAiTool[] {
    return this.loadedPluginAiTools.map((tool) => ({ ...tool }))
  }

  getLoadedPluginFields(): TrustedPluginFieldType[] {
    return this.loadedPluginFields.map((field) => ({ ...field }))
  }

  clear(): void {
    this.registry.clear()
    this.loadedPlugins = []
    this.loadedPluginAiTools = []
    this.loadedPluginFields = []
    this.loadedPluginRoutes = []
  }

  createLoadedPluginRoutesController(): AnyElysia {
    const app = new Elysia() as AnyElysia
    for (const routeFactory of this.loadedPluginRoutes) {
      app.use(routeFactory.createRoute() as AnyElysia)
    }
    return app
  }

  /** Shared per-manifest load pipeline used by both sync and async loaders. */
  private processManifest(
    state: PluginLoadState,
    manifest: PluginManifest,
    manifests: PluginManifest[],
    trustedPluginResolver: (name: string) => TrustedPluginDefinition | undefined,
    opts: { enabled: boolean; activeBindings?: Record<string, unknown> }
  ): void {
    const trustedPlugin = trustedPluginResolver(manifest.name)

    if (!opts.enabled) {
      state.loadedPlugins.push(buildDisabledPluginMetadata(manifest, trustedPlugin))
      return
    }

    const admissionFailure = validatePluginAdmission(
      manifest,
      manifests,
      trustedPlugin,
      opts.activeBindings,
      state.claimedRouteNames
    )
    if (admissionFailure) {
      state.loadedPlugins.push(buildBlockedPluginMetadata(manifest, admissionFailure))
      return
    }
    if (!trustedPlugin) return

    registerPluginHooksToolsAndFields(this.registry, state, trustedPlugin)
    const { adminMenu, blockedAdminMenuLabels } = getTrustedAdminMenu(
      manifest.name,
      trustedPlugin
    )
    const routes = collectSandboxedPluginRoutes(state, manifest.name, trustedPlugin)
    state.loadedPlugins.push(
      buildLoadedPluginMetadata(manifest, trustedPlugin, routes, adminMenu, blockedAdminMenuLabels)
    )
  }

  loadPluginsSync(
    manifests: PluginManifest[],
    trustedPluginResolver: (name: string) => TrustedPluginDefinition | undefined = getTrustedPluginDefinition
  ): PluginRegistry {
    resetRegistryForReload(this.registry)
    this.loadedPlugins = []
    this.loadedPluginAiTools = []
    this.loadedPluginFields = []
    this.loadedPluginRoutes = []
    const state = this.loadState()

    for (const manifest of manifests) {
      this.processManifest(state, manifest, manifests, trustedPluginResolver, {
        enabled: !isDisabledManifest(manifest, manifest.enabled !== false),
      })
    }

    return this.registry
  }

  async loadPlugins(
    manifests: PluginManifest[],
    trustedPluginResolver: (name: string) => TrustedPluginDefinition | undefined = getTrustedPluginDefinition,
    options: PluginLoadOptions = {}
  ): Promise<PluginRegistry> {
    if (!options.kv) {
      return this.loadPluginsSync(manifests, trustedPluginResolver)
    }
    resetRegistryForReload(this.registry)
    this.loadedPlugins = []
    this.loadedPluginAiTools = []
    this.loadedPluginFields = []
    this.loadedPluginRoutes = []
    const state = this.loadState()

    for (const manifest of manifests) {
      const kvEnabled = await this.registry.isPluginEnabled(options.kv, manifest.name)
      this.processManifest(state, manifest, manifests, trustedPluginResolver, {
        enabled: !isDisabledManifest(manifest, kvEnabled),
        activeBindings: { CACHE: options.kv },
      })
    }

    return this.registry
  }

  async reloadConfiguredPlugins(
    rawConfig: string | undefined,
    options: PluginLoadOptions = {}
  ): Promise<PluginRegistry> {
    return this.loadPlugins(parsePluginConfig(rawConfig), getTrustedPluginDefinition, options)
  }
}

const registryRuntimeMap = new WeakMap<PluginRegistry, PluginRuntime>()

export function createPluginRuntime(registry?: PluginRegistry): PluginRuntime {
  return new PluginRuntime(registry)
}

export const defaultPluginRuntime = createPluginRuntime(pluginRegistry)
let lastActivePluginRuntime: PluginRuntime = defaultPluginRuntime

export function getPluginRuntimeForRegistry(registry: PluginRegistry): PluginRuntime {
  let runtime = registryRuntimeMap.get(registry)
  if (!runtime) {
    runtime = createPluginRuntime(registry)
    registryRuntimeMap.set(registry, runtime)
  }
  return runtime
}

export async function loadPlugins(
  manifests: PluginManifest[],
  registry: PluginRegistry = defaultPluginRuntime.registry,
  trustedPluginResolver: (name: string) => TrustedPluginDefinition | undefined = getTrustedPluginDefinition,
  options: PluginLoadOptions = {}
): Promise<PluginRegistry> {
  const runtime = getPluginRuntimeForRegistry(registry)
  lastActivePluginRuntime = runtime
  return runtime.loadPlugins(manifests, trustedPluginResolver, options)
}

export async function reloadConfiguredPlugins(
  rawConfig: string | undefined,
  registry: PluginRegistry = defaultPluginRuntime.registry,
  options: PluginLoadOptions = {}
): Promise<PluginRegistry> {
  const runtime = getPluginRuntimeForRegistry(registry)
  lastActivePluginRuntime = runtime
  return runtime.reloadConfiguredPlugins(rawConfig, options)
}

export function loadConfiguredPluginsSync(
  rawConfig: string | undefined,
  runtime: PluginRuntime = defaultPluginRuntime
): PluginRegistry {
  lastActivePluginRuntime = runtime
  return runtime.loadPluginsSync(parsePluginConfig(rawConfig))
}

export function getLoadedPlugins(runtime?: PluginRuntime): LoadedPluginMetadata[] {
  return (runtime ?? lastActivePluginRuntime).getLoadedPlugins()
}

export function getLoadedPluginAiTools(runtime?: PluginRuntime): TrustedPluginAiTool[] {
  return (runtime ?? lastActivePluginRuntime).getLoadedPluginAiTools()
}

export function getLoadedPluginFields(runtime?: PluginRuntime): TrustedPluginFieldType[] {
  return (runtime ?? lastActivePluginRuntime).getLoadedPluginFields()
}

export function createLoadedPluginRoutesController(runtime?: PluginRuntime): AnyElysia {
  return (runtime ?? lastActivePluginRuntime).createLoadedPluginRoutesController()
}

export function clearLoadedPlugins(runtime?: PluginRuntime): void {
  (runtime ?? lastActivePluginRuntime).clear()
}

export function createPluginRegistry(initialTimeoutMs?: number): PluginRegistry {
  const reg = createDefaultRegistry()
  if (typeof initialTimeoutMs === 'number' && typeof reg.setHookTimeoutMs === 'function') {
    reg.setHookTimeoutMs(initialTimeoutMs)
  }
  return reg
}

