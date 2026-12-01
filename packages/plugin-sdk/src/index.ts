export const PLUGIN_SDK_VERSION = '0.1.0' as const

/**
 * The exact set of command types the EdgeCMS command engine accepts from a plugin's
 * `aiTools[].toCommands()` output. The server gates every generated command against
 * this union (packages/schemas `commands.ts` `commandType`, validated in the core API's
 * plugins `plugin-loader.ts` `sanitizeToolCommands`) and additionally caps
 * forwarded commands at 20 per tool run: a command whose type is outside this union,
 * or an over-cap overflow, is DROPPED with only a server-side log line. Before this
 * narrowing the type was `string`, so such a plugin compiled cleanly against the
 * published SDK and then silently applied zero commands.
 *
 * This union is a deliberate duplicate of the schemas package literal list:
 * `@edgecms/schemas` is not publishable, so real plugin consumers cannot import it.
 * packages/plugin-sdk/src/__tests__/command-type-sync.test.ts fails the build if the
 * two lists ever diverge -- do not edit one without the other.
 *
 * BREAKING for existing authors: code that annotated a command with an unlisted string
 * (e.g. `type: 'createPost'`) used to compile and now errors at authoring time, which
 * is the point -- it never worked at runtime.
 */
export type PluginCommandType =
  | 'createEntry'
  | 'updateEntry'
  | 'deleteEntry'
  | 'bulkUpdate'
  | 'updateSingleton'
  | 'linkRelation'
  | 'unlinkRelation'
  | 'publishNow'
  | 'unpublishNow'
  | 'schedulePublish'
  | 'scheduleUnpublish'
  | 'cancelSchedule'
  | 'transaction'

/** Upper bound on commands a single AI-tool run may forward; overflow is dropped server-side. */
export const PLUGIN_TOOL_COMMAND_CAP = 20 as const

export type PluginHookContext = {
  requestId: string
  pathname: string
  method: string
  tenantScope?: string
  commandType?: string
  commandStatus?: 'success' | 'failed' | 'dry_run'
  commandId?: string
  actorSource?: string
  prompt?: string
  dryRun?: boolean
  commandCount?: number
}

export type PluginHook = (ctx: PluginHookContext) => void | Promise<void>

export type PluginHookName = 'beforeCommand' | 'afterCommand' | 'beforeAiCommand'

export type HookName = PluginHookName

export type PluginGeneratedCommand<
  TType extends PluginCommandType = PluginCommandType,
  TPayload extends Record<string, unknown> = Record<string, unknown>,
> = {
  type: TType
  payload: TPayload
}

export type PluginSchemaLike = unknown

export type PluginAiTool<
  TCommand extends PluginGeneratedCommand = PluginGeneratedCommand,
  TSchema = PluginSchemaLike,
> = {
  name: string
  description: string
  parameters: TSchema
  toCommands: (args: Record<string, unknown>) => TCommand[]
}

export type PluginRouteFactory<TApp = unknown> = () => TApp

export type PluginRouteKind = 'admin'

export type PluginRoutePath<TPluginName extends string = string> =
  | `/api/admin/plugins/${TPluginName}`
  | `/api/admin/plugins/${TPluginName}/${string}`

export type PluginRouteDescriptor<TPluginName extends string = string> = {
  name: string
  kind: PluginRouteKind
  path: PluginRoutePath<TPluginName>
}

export type PluginHealthResponse<TPluginName extends string = string> = {
  success: true
  data: {
    plugin: TPluginName
    status: 'ok' | 'healthy'
  }
}

export type PluginPreviewRevalidationEvent =
  | 'entry.published'
  | 'entry.updated'
  | 'entry.unpublished'

export type PluginPreviewRevalidationPayload = {
  event: PluginPreviewRevalidationEvent
  path: string
  tenantScope?: string
  contentId?: string
}

export type PluginSignedRevalidationRequest = {
  destination: string
  method: 'POST'
  headers: Record<'x-edgecms-signature' | 'x-webhook-signature', string>
  payload: PluginPreviewRevalidationPayload
}

export type PluginFieldType<TSchema = PluginSchemaLike> = {
  type: string
  label: string
  validator: TSchema
  defaultValue?: unknown
}

export type PluginMetadata = {
  displayName: string
  description: string
  version: string
  author?: string
  category?: string
  permissions?: string[]
}

export type PluginAdminMenuItem = {
  label: string
  path: string
  group?: string
}

export type PluginDefinition<
  TApp = unknown,
  TCommand extends PluginGeneratedCommand = PluginGeneratedCommand,
  TSchema = PluginSchemaLike,
> = {
  metadata?: PluginMetadata
  hooks: Partial<Record<PluginHookName, PluginHook>>
  aiTools?: PluginAiTool<TCommand, TSchema>[]
  routes?: Record<string, PluginRouteFactory<TApp>>
  fields?: PluginFieldType<TSchema>[]
  adminMenu?: PluginAdminMenuItem[]
}

export type TrustedPluginDefinition<
  TApp = unknown,
  TCommand extends PluginGeneratedCommand = PluginGeneratedCommand,
  TSchema = PluginSchemaLike,
> = PluginDefinition<TApp, TCommand, TSchema>

export type PluginCapability =
  | 'content:read'
  | 'content:write'
  | 'media:read'
  | 'media:write'
  | 'network:fetch'

export type PluginAdmissionRejectionCode =
  | 'DUPLICATE_OWNERSHIP'
  | 'MISSING_DEPENDENCY'
  | 'CYCLIC_DEPENDENCY'
  | 'INCOMPATIBLE_CORE'
  | 'INCOMPATIBLE_SDK'
  | 'MISSING_REQUIRED_BINDING'
  | 'UNAUTHORIZED_CONTRIBUTION'
  | 'UNTRUSTED_CATALOG'
  | 'UNAUTHORIZED_CAPABILITY'

export type PluginManifest = {
  name: string
  enabled?: boolean
  version?: string
  coreVersionRange?: string
  sdkVersionRange?: string
  dependencies?: string[]
  requiredBindings?: Array<'DB' | 'CACHE' | 'MEDIA' | 'WEBHOOK_QUEUE' | 'PUBLISH_SCHEDULER'>
  capabilities?: PluginCapability[]
  hooks?: Partial<Record<PluginHookName, PluginHook>>
  metadata?: PluginMetadata
}

export type LoadedPluginStatus = 'loaded' | 'blocked' | 'disabled'

export type LoadedPluginSandbox = 'trusted_catalog' | 'worker_isolate' | 'untrusted_isolate'

export type LoadedPluginMetadata = {
  name: string
  enabled: boolean
  hooks: PluginHookName[]
  aiTools: string[]
  routes: string[]
  adminRoutes: string[]
  publicRoutes: string[]
  status: LoadedPluginStatus
  sandbox: LoadedPluginSandbox
  metadata?: PluginMetadata
  adminMenu: PluginAdminMenuItem[]
  reason?: string
  rejectionCode?: PluginAdmissionRejectionCode
}

export type PluginAdminListResponse = {
  success: true
  data: LoadedPluginMetadata[]
}

export type PluginAdminToggleResponse = {
  success: true
  data: {
    pluginName: string
    enabled: boolean
  }
}
