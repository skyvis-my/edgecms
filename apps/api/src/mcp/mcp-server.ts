import type { CommandContext } from '@/commands/engine'
import { Type, createSchema, SchemaError } from '@/shared/schemas/typebox'
import { executeCommand } from '@/commands/engine'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { isEntryVisibleAtRequestTime } from '@/entries/public-visibility'
import {
  createPreviewReceipt,
  markPreviewReceiptConsumed,
  verifyPreviewReceipt,
} from '@/ai/preview-receipt.service'
import { AI_DISABLED_MESSAGE, isTenantAiEnabled } from '@/ai/ai-access'
import { deriveAiCommandIdempotencyKey } from '@/shared/utils/idempotency-key'
// R10 P1-13 (MAIN parity): viewer-equivalent callers may use read tools
// but only for publicly visible rows; contexts without actorRole are
// internal/trusted and stay ungated (the engine re-checks authoritatively).
function mcpRoleCanMutate(role: string): boolean {
  return (
    role === 'editor' ||
    role === 'admin' ||
    role === 'owner' ||
    role === 'super_admin' ||
    role === 'superadmin'
  )
}

/**
 * Tools that stage or execute mutations. Callers whose resolved role
 * cannot mutate (e.g. viewers) are denied these tools at the MCP layer
 * (read-only tools stay available); the engine remains the backstop.
 */
const MCP_MUTATION_TOOLS = new Set(['edgecms_preview_command', 'edgecms_execute_command'])

function mcpMutationAllowed(ctx: CommandContext): boolean {
  // R32 P2 (AUTH-A02): verified-email SA grant — forks threaded the flag
  // into ctx but the gate never evaluated it.
  if (ctx.actorSuperAdminByEmail === true) return true
  if (ctx.actorRole === undefined || mcpRoleCanMutate(ctx.actorRole)) return true
  return !!(
    ctx.tenantScope &&
    ctx.actorTenantId === ctx.tenantScope &&
    ctx.actorTenantRole &&
    (ctx.actorTenantRole === 'owner' ||
      ctx.actorTenantRole === 'admin' ||
      ctx.actorTenantRole === 'editor')
  )
}

function mcpViewerRestricted(ctx: CommandContext): boolean {
  return ctx.actorRole !== undefined && !mcpMutationAllowed(ctx)
}

import { ragService } from '@/ai/rag.service'
import type { CommandEnvelope, CommandResult, CommandType } from '@edgecms/schemas/commands'

interface McpJsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'edgecms_list_collections',
    description: 'List all content collections in the current tenant scope (safe metadata without secrets).',
    inputSchema: {
      type: 'object',
      properties: {
      },
    },
  },
  {
    name: 'edgecms_get_schema',
    description: 'Get schema definition, field types, and validation rules for a specific collection.',
    inputSchema: {
      type: 'object',
      required: ['collectionSlug'],
      properties: {
        collectionSlug: { type: 'string', description: 'The unique slug of the collection' },
      },
    },
  },
  {
    name: 'edgecms_list_entries',
    description: 'List or query entries from a collection with pagination.',
    inputSchema: {
      type: 'object',
      required: ['collectionSlug'],
      properties: {
        collectionSlug: { type: 'string', description: 'The collection slug' },
        page: { type: 'number', description: 'Page number (default 1)' },
        perPage: { type: 'number', description: 'Items per page (default 20, max 100)' },
        status: { type: 'string', enum: ['draft', 'published', 'scheduled', 'archived'] },
      },
    },
  },
  {
    name: 'edgecms_get_entry',
    description: 'Get full content data for an entry by entry ID.',
    inputSchema: {
      type: 'object',
      required: ['entryId'],
      properties: {
        entryId: { type: 'string', description: 'The ID of the entry' },
      },
    },
  },
  {
    name: 'edgecms_preview_command',
    description:
      'Dry-run preview an entry or relation mutation through the EdgeCMS Command Engine. Generates an immutable SHA-256 preview receipt required for execution.',
    inputSchema: {
      type: 'object',
      required: ['type', 'payload'],
      properties: {
        type: {
          type: 'string',
          enum: [
            'createEntry',
            'updateEntry',
            'deleteEntry',
            'bulkUpdate',
            'updateSingleton',
            'linkRelation',
            'unlinkRelation',
            'publishNow',
            'unpublishNow',
            'schedulePublish',
            'scheduleUnpublish',
            'cancelSchedule',
          ],
          description: 'Command type to preview',
        },
        payload: {
          type: 'object',
          description: 'Payload specific to the command type',
        },
        optimisticVersion: {
          type: 'number',
          description: 'Expected version number of the target entry for optimistic locking',
        },
      },
    },
  },
  {
    name: 'edgecms_execute_command',
    description:
      'Execute a previously previewed command. Requires the immutable SHA-256 preview receipt generated by edgecms_preview_command.',
    inputSchema: {
      type: 'object',
      required: ['previewReceipt'],
      properties: {
        previewReceipt: {
          type: 'string',
          description: 'The immutable preview receipt ID returned from edgecms_preview_command',
        },
        command: {
          type: 'object',
          description: 'Optional command verification envelope matching the preview receipt',
        },
      },
    },
  },
  {
    name: 'edgecms_search_rag',
    description:
      'Search content semantically using Vectorize RAG across published entries. Supports natural language queries.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'The natural language search query' },
        collectionSlug: { type: 'string', description: 'Optional collection slug filter' },
        limit: { type: 'number', description: 'Maximum number of results to return (default 5, max 20)' },
      },
    },
  },
]

type McpToolCallResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

function errorToolResult(text: string): McpToolCallResult {
  return { content: [{ type: 'text', text }], isError: true }
}

function jsonToolResult(value: unknown): McpToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function failedCommandResult(
  result: Pick<CommandResult, 'error' | 'commandId'>,
  results: CommandResult[]
): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ status: 'failed', error: result.error, commandId: result.commandId, results }) }],
    isError: true,
  }
}

function tenantIdFor(ctx: CommandContext, args: Record<string, unknown>): string | undefined {
  return (args.tenantId as string | undefined) ?? ctx.tenantScope
}

async function toolListCollections(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const tenantId = tenantIdFor(ctx, args)
  const collections = await collectionsRepository.findAll(ctx.db, tenantId)
  const sanitized = collections.map((col) => ({
    id: col.id,
    name: col.name,
    slug: col.slug,
    singleton: col.singleton,
    defaultLocale: col.defaultLocale,
    supportedLocales: col.supportedLocales,
    fieldCount: col.fields.length,
    fieldsSummary: col.fields.map((f) => ({ name: f.name, type: f.type, required: f.required })),
  }))
  return jsonToolResult(sanitized)
}

async function toolGetSchema(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const collectionSlug = args.collectionSlug as string
  const tenantId = tenantIdFor(ctx, args)
  const collection = await collectionsRepository.findBySlug(ctx.db, collectionSlug, tenantId)
  if (!collection) {
    return errorToolResult(`Collection '${collectionSlug}' not found`)
  }
  // Allowlist projection like toolListCollections: never serialize the raw
  // row (tenant scope, timestamps, future internal columns). MAIN parity.
  return jsonToolResult({
    id: collection.id,
    name: collection.name,
    slug: collection.slug,
    singleton: collection.singleton,
    defaultLocale: collection.defaultLocale,
    supportedLocales: collection.supportedLocales,
    fields: collection.fields,
  })
}

async function toolListEntries(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const collectionSlug = args.collectionSlug as string
  const tenantId = tenantIdFor(ctx, args)
  const collection = await collectionsRepository.findBySlug(ctx.db, collectionSlug, tenantId)
  if (!collection) {
    return errorToolResult(`Collection '${collectionSlug}' not found`)
  }
  const page = Math.max(1, Number(args.page) || 1)
  const perPage = Math.min(100, Math.max(1, Number(args.perPage) || 20))
  const status = args.status as string | undefined

  const entriesResult = mcpViewerRestricted(ctx)
    ? await entriesRepository.findVisibleByCollection(ctx.db, {
        collectionId: collection.id,
        page,
        perPage,
      })
    : await entriesRepository.findAll(ctx.db, {
        collectionId: collection.id,
        tenantId,
        page,
        perPage,
        status,
      })
  return jsonToolResult(entriesResult)
}

async function toolGetEntry(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const entryId = args.entryId as string
  const tenantId = tenantIdFor(ctx, args)
  const entry = await entriesRepository.findById(ctx.db, entryId, tenantId)
  if (!entry || (mcpViewerRestricted(ctx) && !isEntryVisibleAtRequestTime(entry))) {
    return errorToolResult(`Entry '${entryId}' not found`)
  }
  return jsonToolResult(entry)
}

/**
 * R16 P26 (MAIN parity): Command types accepted by edgecms_preview_command.
 * 'transaction' is deliberately excluded — multi-command transactions are
 * only built by the server from a verified multi-command receipt, never
 * from raw MCP args. Malformed payloads are rejected at this boundary.
 */
const MCP_PREVIEW_COMMAND_TYPES = [
  'createEntry',
  'updateEntry',
  'deleteEntry',
  'bulkUpdate',
  'updateSingleton',
  'linkRelation',
  'unlinkRelation',
  'publishNow',
  'unpublishNow',
  'schedulePublish',
  'scheduleUnpublish',
  'cancelSchedule',
] as const

const MCP_PREVIEW_ARGS_SCHEMA = createSchema(
  Type.Object({
    type: Type.Union(MCP_PREVIEW_COMMAND_TYPES.map((commandType) => Type.Literal(commandType))),
    payload: Type.Record(Type.String(), Type.Unknown()),
    optimisticVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  })
)

async function toolPreviewCommand(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const parsedArgs = MCP_PREVIEW_ARGS_SCHEMA(args)
  if (parsedArgs instanceof SchemaError) {
    return errorToolResult(
      `Invalid arguments for edgecms_preview_command: ${parsedArgs.toString()}`
    )
  }
  const type = parsedArgs.type as CommandType
  const payload = parsedArgs.payload
  const optimisticVersion = parsedArgs.optimisticVersion

  const envelope: CommandEnvelope = {
    type,
    payload,
    optimisticVersion,
    actor: {
      userId: ctx.actor.userId,
      source: 'ai',
    },
    dryRun: true,
    timestamp: new Date().toISOString(),
  }

  const result = await executeCommand(ctx, envelope)

  // R10 P3-14: never mint a receipt for a failed preview.
  if (result.status !== 'dry_run') {
    return errorToolResult(
      `Dry-run preview failed (${result.status}): ${result.error?.message ?? 'command engine rejected the preview'}`
    )
  }

  const receipt = await createPreviewReceipt({
    commands: [envelope],
    userId: ctx.actor.userId,
    tenantId: ctx.tenantScope,
    kv: ctx.kv,
  })

  return jsonToolResult({
    status: 'dry_run',
    commandType: type,
    diff: result.diff,
    previewReceipt: receipt.receiptId,
    sha256Hash: receipt.hash,
    expiresAt: receipt.expiresAt,
    message:
      'Dry-run preview completed successfully. To execute these mutations, call edgecms_execute_command with this previewReceipt.',
  })
}

function reownSubsPayload<P>(payload: P, actor: CommandEnvelope['actor']): P {
  const commands = (payload as { commands?: unknown } | undefined)?.commands
  if (!Array.isArray(commands)) return payload
  return {
    ...(payload as Record<string, unknown>),
    commands: (commands as CommandEnvelope[]).map((sub) => ({
      ...sub,
      actor,
      dryRun: false,
    })),
  } as P
}

async function executeStagedCommand(
  ctx: CommandContext,
  stagedCommand: CommandEnvelope,
  previewReceiptId: string,
  // R5 P2 (MAIN R7-F1 parity): position-keyed ledger slot for this receipt, so
  // a replay after a lost consumption write cannot re-apply the mutation.
  executionKey: string
): Promise<CommandResult> {
  const executionEnvelope: CommandEnvelope = {
    ...stagedCommand,
    // R25 A02: re-own the staged actor to the MCP caller (receipt binds
    // this userId at verify time) — staged authority must not pass RBAC.
    actor: { userId: ctx.actor.userId, source: 'ai' },
    // R27 P2: a single staged leg may itself be a transaction — re-own
    // its sub-actors too, not just the top envelope.
    payload: reownSubsPayload(stagedCommand.payload, {
      userId: ctx.actor.userId,
      source: 'ai',
    }),
    dryRun: false,
    previewReceipt: previewReceiptId,
    idempotencyKey: executionKey,
    timestamp: new Date().toISOString(),
  }
  return executeCommand(ctx, executionEnvelope)
}

async function executeStagedTransaction(
  ctx: CommandContext,
  commands: CommandEnvelope[],
  previewReceiptId: string,
  executionKey: string
): Promise<CommandResult> {
  const txEnvelope: CommandEnvelope = {
    type: 'transaction',
    payload: {
      commands: commands.map((cmd) => ({
        ...cmd,
        // R25 A02: re-own sub actors too (parity with the tx actor).
        actor: { userId: ctx.actor.userId, source: 'ai' },
        payload: reownSubsPayload(cmd.payload, {
          userId: ctx.actor.userId,
          source: 'ai',
        }),
        dryRun: false,
        previewReceipt: undefined,
      })),
    },
    dryRun: false,
    previewReceipt: previewReceiptId,
    idempotencyKey: executionKey,
    actor: {
      userId: ctx.actor.userId,
      source: 'ai',
    },
    timestamp: new Date().toISOString(),
  }
  return executeCommand(ctx, txEnvelope)
}

function successResult(results: CommandResult[]): McpToolCallResult {
  if (results.length === 1) {
    const only = results[0]
    return jsonToolResult({
      status: 'success',
      commandId: only?.commandId,
      type: only?.type,
      data: only?.data,
      executedAt: only?.executedAt,
    })
  }
  return jsonToolResult({ status: 'success', results })
}

type StagedReceipt = { previewReceiptId: string; commands: CommandEnvelope[] }

async function resolveStagedReceipt(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<StagedReceipt | McpToolCallResult> {
  const previewReceiptId = args.previewReceipt as string
  if (!previewReceiptId) {
    return errorToolResult('Error: previewReceipt is required to execute a command')
  }

  const verification = await verifyPreviewReceipt({
    receiptId: previewReceiptId,
    userId: ctx.actor.userId,
    tenantId: ctx.tenantScope,
    kv: ctx.kv,
    commandsToVerify: args.command ? [args.command as CommandEnvelope] : undefined,
  })

  if (!verification.valid || !verification.receipt) {
    return errorToolResult(
      `Preview receipt verification failed: ${verification.message ?? verification.error}`
    )
  }

  const commands = verification.receipt.commands
  if (!commands || commands.length === 0) {
    return errorToolResult('Preview receipt contains no staged commands')
  }

  return { previewReceiptId, commands }
}

async function toolExecuteCommand(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const staged = await resolveStagedReceipt(ctx, args)
  if (!('commands' in staged)) {
    return staged
  }

  const { previewReceiptId, commands } = staged
  // One slot per staged POSITION of the verified receipt (MAIN R7-F1).
  const executionKeys = await Promise.all(
    commands.map((_, index) => deriveAiCommandIdempotencyKey(previewReceiptId, index))
  )
  const results: CommandResult[] = []
  if (commands.length === 1) {
    const result = await executeStagedCommand(ctx, commands[0]!, previewReceiptId, executionKeys[0]!)
    results.push(result)
    if (result.status === 'failed') {
      return failedCommandResult(result, results)
    }
  } else {
    const txResult = await executeStagedTransaction(ctx, commands, previewReceiptId, executionKeys[0]!)
    if (txResult.status === 'failed') {
      return failedCommandResult(txResult, [txResult])
    }
    const subResults = (txResult.data?.subResults as CommandResult[] | undefined) ?? [txResult]
    results.push(...subResults)
  }

  await markPreviewReceiptConsumed(previewReceiptId, ctx.kv, ctx.tenantScope)

  return successResult(results)
}

async function toolSearchRag(
  ctx: CommandContext,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  const query = args.query as string
  if (!query || typeof query !== 'string') {
    return errorToolResult('Error: query is required for edgecms_search_rag')
  }
  const tenantId = tenantIdFor(ctx, args)
  const collectionSlug = args.collectionSlug as string | undefined
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 5))

  const results = await ragService.searchRag({
    db: ctx.db,
    env: ctx.env,
    query,
    tenantId,
    collectionSlug,
    limit,
  })

  return jsonToolResult(results)
}

const MCP_TOOL_HANDLERS = new Map<string, (ctx: CommandContext, args: Record<string, unknown>) => Promise<McpToolCallResult>>([
  ['edgecms_list_collections', toolListCollections],
  ['edgecms_get_schema', toolGetSchema],
  ['edgecms_list_entries', toolListEntries],
  ['edgecms_get_entry', toolGetEntry],
  ['edgecms_preview_command', toolPreviewCommand],
  ['edgecms_execute_command', toolExecuteCommand],
  ['edgecms_search_rag', toolSearchRag],
])

async function handleMcpToolCall(
  ctx: CommandContext,
  name: string,
  args: Record<string, unknown> = {}
): Promise<McpToolCallResult> {
  // R19 P2-32 (MAIN parity): mutation tools require an allowlisted
  // role at the MCP layer too — preview/dry-run receipt minting must
  // not ride a viewer past the engine's execute-time denial.
  if (MCP_MUTATION_TOOLS.has(name) && mcpViewerRestricted(ctx)) {
    return errorToolResult(
      `Forbidden: tool '${name}' requires an editor or admin role; the current role is '${ctx.actorRole}'.`
    )
  }
  const requestedTenant = typeof args.tenantId === 'string' ? args.tenantId : undefined
  if (requestedTenant && requestedTenant !== ctx.tenantScope) {
    // Tenant-scoped endpoints never allow overrides. On the global mount only a
    // deployment API-key actor or a super-admin actor may name another tenant;
    // any other authenticated caller stays pinned to their context scope.
    const privileged = ctx.actorKind === 'api-key' || ctx.isSuperAdminActor === true
    if (ctx.tenantScope || !privileged) {
      return errorToolResult(
        'Error: tenantId override is not allowed for this actor (deployment API key or super admin required)'
      )
    }
  }
  const effectiveTenant = ctx.tenantScope ?? requestedTenant
  if (name !== 'edgecms_search_rag' && !(await isTenantAiEnabled({ db: ctx.db, workerEnv: ctx.env, tenantId: effectiveTenant }))) {
    return errorToolResult(`Error: ${AI_DISABLED_MESSAGE}`)
  }

  const tool = MCP_TOOLS.find((t) => t.name === name)
  const missing = (tool?.inputSchema.required ?? []).filter(
    (key) => args[key] === undefined || args[key] === null || args[key] === ''
  )
  if (missing.length > 0) {
    return errorToolResult(`Error: missing required argument(s): ${missing.join(', ')}`)
  }

  try {
    const handler = MCP_TOOL_HANDLERS.get(name)
    if (!handler) {
      return errorToolResult(`Unknown MCP tool: ${name}`)
    }
    return await handler(ctx, args)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return errorToolResult(`Tool execution failed: ${message}`)
  }
}

const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
export const MCP_LATEST_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0]

function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === 'string' &&
    (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_LATEST_PROTOCOL_VERSION
}

function isValidId(id: unknown): id is string | number | null {
  return id === null || typeof id === 'string' || typeof id === 'number'
}

// fallow-ignore-next-line complexity
export async function processMcpMessage(
  ctx: CommandContext,
  message: unknown
): Promise<McpJsonRpcResponse | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const request = message as Partial<McpJsonRpcRequest> & { result?: unknown; error?: unknown }
  const hasId = 'id' in request && request.id !== undefined

  if (request.method === undefined && hasId && ('result' in request || 'error' in request)) {
    return null
  }
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' || (hasId && !isValidId(request.id))) {
    return {
      jsonrpc: '2.0',
      id: hasId && isValidId(request.id) ? request.id : null,
      error: { code: -32600, message: 'Invalid Request' },
    }
  }
  if (!hasId) return null

  const id = request.id ?? null
  const method = request.method
  const params =
    request.params && typeof request.params === 'object' ? request.params : ({} as Record<string, unknown>)

  switch (method) {
    case 'initialize': {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'edgecms-mcp-server',
            version: '1.0.0',
          },
        },
      }
    }

    case 'tools/list': {
      // R31 P2 (AI-F1): mirror the tools/call AI gate — AI off lists only
      // the D1-fallback search tool.
      const aiEnabled = await isTenantAiEnabled({
        db: ctx.db,
        workerEnv: ctx.env,
        tenantId: ctx.tenantScope,
      })
      const visible = mcpMutationAllowed(ctx)
        ? MCP_TOOLS
        : MCP_TOOLS.filter((toolDef) => !MCP_MUTATION_TOOLS.has(toolDef.name))
      return {
        jsonrpc: '2.0',
        id,
        result: {
          // R32 P2 (AI-02): global mount (no tenantScope) lists search-only —
          // the call leg resolves args.tenantId and may deny AI-disabled tenants.
          tools: aiEnabled && ctx.tenantScope
            ? visible
            : visible.filter((toolDef) => toolDef.name === 'edgecms_search_rag'),
        },
      }
    }

    case 'tools/call': {
      const toolName = params.name
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {}
      if (!toolName || typeof toolName !== 'string') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: 'Missing "name" parameter in tools/call',
          },
        }
      }

      const toolResult = await handleMcpToolCall(ctx, toolName, toolArgs)
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult,
      }
    }

    case 'ping': {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      }
    }

    default: {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      }
    }
  }
}
