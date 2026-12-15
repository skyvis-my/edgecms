import type { CommandContext } from '@/commands/engine'
import { executeCommand } from '@/commands/engine'
import { collectionsRepository } from '@/collections/collections.repository'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { entriesRepository } from '@/entries/entries.repository'
import {
  createPreviewReceipt,
  markPreviewReceiptConsumed,
  verifyPreviewReceipt,
} from '@/ai/preview-receipt.service'
import { ragService } from '@/ai/rag.service'
import { Type, createSchema, SchemaError } from '@/shared/schemas/typebox'
import { deriveAiCommandIdempotencyKey } from '@/shared/utils/idempotency-key'
import { publicEntryStatuses } from '@/shared/schemas/entry'
import type { CommandEnvelope, CommandResult, CommandType } from '@edgecms/schemas/commands'

export interface McpJsonRpcRequest {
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

/**
 * Tools that stage or execute mutations. Callers whose resolved role cannot
 * mutate (e.g. viewers) are denied these tools; read-only tools stay available.
 */
const MCP_MUTATION_TOOLS = new Set(['edgecms_preview_command', 'edgecms_execute_command'])

function mcpRoleCanMutate(role: string): boolean {
  return role === 'editor' || role === 'admin' || role === 'owner' || role === 'super_admin'
}

/**
 * The request boundary (mcp.controller) always resolves actorRole and defaults
 * unknown principals to 'viewer'. Contexts without actorRole are internal /
 * trusted callers (e.g. the command engine itself) and are not role-gated here.
 */
/**
 * Viewer-equivalent callers (resolved role cannot mutate, including via
 * tenant membership) may use read tools but only for publicly visible
 * rows. Contexts without actorRole are internal/trusted (see above).
 */
function mcpViewerRestricted(ctx: CommandContext): boolean {
  return ctx.actorRole !== undefined && !mcpMutationAllowed(ctx)
}

function isoTime(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Mirrors buildPublicVisibilityConditions (entries/visibility.ts) in JS. */
function isPubliclyVisibleEntry(entry: {
  status?: unknown
  publishAt?: unknown
  unpublishAt?: unknown
}): boolean {
  const status = typeof entry.status === 'string' ? entry.status : ''
  if (!(publicEntryStatuses as readonly string[]).includes(status)) return false
  const publishAt = isoTime(entry.publishAt)
  const unpublishAt = isoTime(entry.unpublishAt)
  if (status !== 'published' && !publishAt) return false
  const now = new Date().toISOString()
  if (publishAt && publishAt > now) return false
  if (unpublishAt && unpublishAt <= now) return false
  return true
}

function mcpMutationAllowed(ctx: CommandContext): boolean {
  if (ctx.actorRole === undefined || mcpRoleCanMutate(ctx.actorRole)) return true
  // W4-02: a tenant owner/editor persona can carry only the global viewer
  // role; the boundary-resolved membership role bound to this tenantScope
  // grants the same mutation rights the HTTP gate sees. The engine
  // re-checks authoritatively before executing.
  return !!(
    ctx.tenantScope &&
    ctx.actorTenantId === ctx.tenantScope &&
    ctx.actorTenantRole &&
    (ctx.actorTenantRole === 'owner' ||
      ctx.actorTenantRole === 'admin' ||
      ctx.actorTenantRole === 'editor')
  )
}

/**
 * Command types accepted by edgecms_preview_command. 'transaction' is
 * deliberately excluded: multi-command transactions are only built by the
 * server from a verified multi-command receipt, never from raw MCP args.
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

/**
 * Boundary validation for preview args (same CallableSchema pattern the AI
 * service uses for tool-call arguments). Rejects unknown/unsupported command
 * types and malformed payloads before anything reaches the command engine.
 */
const MCP_PREVIEW_ARGS_SCHEMA = createSchema(
  Type.Object({
    type: Type.Union(MCP_PREVIEW_COMMAND_TYPES.map((commandType) => Type.Literal(commandType))),
    payload: Type.Record(Type.String(), Type.Unknown()),
    optimisticVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  })
)

function invalidArgs(message: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * The ONE resolved preview-receipt scope for MCP calls. Mint, verify and
 * mark-consumed must all derive the KV key from this same expression, or the
 * consumed flag lands on a key nobody reads and cross-isolate replay
 * protection silently degrades to the in-process memoryReceiptStore
 * (isolate-local; gone on the next invocation).
 *
 * Scope contract (mcp-server.security.test.ts:137): the value comes ONLY from
 * ctx.tenantScope — never from caller-supplied args. `?? 'global'` is the same
 * default the mint/verify sites already used; the key format is unchanged, so
 * existing receipts need no migration.
 */
function mcpReceiptScope(ctx: CommandContext): string {
  return ctx.tenantScope ?? 'global'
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
          enum: [...MCP_PREVIEW_COMMAND_TYPES],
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

/**
 * R7-F1: the replay slot for one POSITION of an MCP-executed preview receipt.
 *
 * `edgecms_execute_command` rebuilt its execution envelopes without an
 * `idempotencyKey`, so the engine minted a fresh `crypto.randomUUID()` per run
 * and the `processed_commands` ledger could not recognise a retry: once the
 * best-effort `markPreviewReceiptConsumed` write is lost (or invisible to another
 * isolate), a second call re-applied mutations that had already committed.
 *
 * POSITION-based and never content-based — two identical staged commands must
 * both apply — and routed through the shared `deriveIdempotencyKey` helper so the
 * 128-character ledger bound (with the engine's `:subIndex` suffix reserved) is
 * enforced rather than silently dropped.
 *
 * Deliberately the SAME `ai-cmd` namespace `ai.service` uses: the key identifies
 * (reviewed plan, position), not which surface pressed the button, so a receipt
 * executed twice across surfaces still cannot duplicate side effects. The
 * accepted cost is a fail-closed `IDEMPOTENCY_CONFLICT` in the exotic case where
 * one surface runs a receipt as N separate commands and another runs the same
 * receipt as one synthesized transaction at position 0 — an error, not a
 * duplicate.
 *
 * `edgecms_preview_command` stays keyless on purpose: the engine terminalizes
 * whatever key a dry-run carries as 'dry_run', which would answer the later
 * apply from the cached diff and mutate nothing.
 */
function mcpExecutionKey(receiptId: string, index: number): Promise<string> {
  return deriveAiCommandIdempotencyKey(receiptId, index)
}

export async function handleMcpToolCall(
  ctx: CommandContext,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  // RBAC gate: mutation tools (preview/execute) require an editor/admin-level
  // role. Viewers are limited to the read-only tools.
  if (MCP_MUTATION_TOOLS.has(name) && !mcpMutationAllowed(ctx)) {
    return {
      content: [
        {
          type: 'text',
          text: `Forbidden: tool '${name}' requires an editor or admin role; the current role is '${ctx.actorRole}'.`,
        },
      ],
      isError: true,
    }
  }

  try {
    switch (name) {
      case 'edgecms_list_collections': {
        const tenantId = ctx.tenantScope ?? 'global'
        const { rows: collections, truncated } =
          await collectionsRepository.findAllWithTruncation(ctx.db, tenantId)
        if (truncated) {
          incrementMetric('collections_findall_truncated_total', { surface: 'mcp' })
          logger.warn('mcp_list_collections_truncated', { tenantId })
        }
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
        return {
          content: [{ type: 'text', text: JSON.stringify(sanitized) }],
        }
      }

      case 'edgecms_get_schema': {
        const collectionSlug = args.collectionSlug
        if (typeof collectionSlug !== 'string' || collectionSlug.length === 0) {
          return invalidArgs('Error: collectionSlug (non-empty string) is required for edgecms_get_schema')
        }
        const tenantId = ctx.tenantScope ?? 'global'
        const collection = await collectionsRepository.findBySlug(ctx.db, collectionSlug, tenantId)
        if (!collection) {
          return {
            content: [{ type: 'text', text: `Collection '${collectionSlug}' not found` }],
            isError: true,
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(collection) }],
        }
      }

      case 'edgecms_list_entries': {
        const collectionSlug = args.collectionSlug
        if (typeof collectionSlug !== 'string' || collectionSlug.length === 0) {
          return invalidArgs('Error: collectionSlug (non-empty string) is required for edgecms_list_entries')
        }
        const tenantId = ctx.tenantScope ?? 'global'
        const collection = await collectionsRepository.findBySlug(ctx.db, collectionSlug, tenantId)
        if (!collection) {
          return {
            content: [{ type: 'text', text: `Collection '${collectionSlug}' not found` }],
            isError: true,
          }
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
        return {
          content: [{ type: 'text', text: JSON.stringify(entriesResult) }],
        }
      }

      case 'edgecms_get_entry': {
        const entryId = args.entryId
        if (typeof entryId !== 'string' || entryId.length === 0) {
          return invalidArgs('Error: entryId (non-empty string) is required for edgecms_get_entry')
        }
        const tenantId = ctx.tenantScope ?? 'global'
        const entry = await entriesRepository.findById(ctx.db, entryId, tenantId)
        if (!entry || (mcpViewerRestricted(ctx) && !isPubliclyVisibleEntry(entry))) {
          return {
            content: [{ type: 'text', text: `Entry '${entryId}' not found` }],
            isError: true,
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(entry) }],
        }
      }

      case 'edgecms_preview_command': {
        // Validate args at the MCP boundary: unknown types (incl.
        // 'transaction') and malformed payloads never reach the engine.
        const parsedArgs = MCP_PREVIEW_ARGS_SCHEMA(args)
        if (parsedArgs instanceof SchemaError) {
          return invalidArgs(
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

        // Execute dry-run preview through the Command Engine
        const result = await executeCommand(ctx, envelope)

        // Generate an immutable preview receipt
        const receipt = await createPreviewReceipt({
          commands: [envelope],
          userId: ctx.actor.userId,
          tenantId: mcpReceiptScope(ctx),
          kv: ctx.kv,
        })

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  status: 'dry_run',
                  commandType: type,
                  diff: result.diff,
                  previewReceipt: receipt.receiptId,
                  sha256Hash: receipt.hash,
                  expiresAt: receipt.expiresAt,
                  message:
                    'Dry-run preview completed successfully. To execute these mutations, call edgecms_execute_command with this previewReceipt.',
                },
                null,
                2
              ),
            },
          ],
        }
      }

      case 'edgecms_execute_command': {
        const previewReceiptId = args.previewReceipt
        if (typeof previewReceiptId !== 'string' || previewReceiptId.length === 0) {
          return invalidArgs('Error: previewReceipt is required to execute a command')
        }
        if (
          args.command !== undefined &&
          (typeof args.command !== 'object' || args.command === null || Array.isArray(args.command))
        ) {
          return invalidArgs('Error: command must be an object matching the preview receipt envelope')
        }

        // Verify the immutable preview receipt
        const verification = await verifyPreviewReceipt({
          receiptId: previewReceiptId,
          userId: ctx.actor.userId,
          tenantId: mcpReceiptScope(ctx),
          kv: ctx.kv,
          commandsToVerify: args.command ? [args.command as CommandEnvelope] : undefined,
        })

        if (!verification.valid || !verification.receipt) {
          return {
            content: [
              {
                type: 'text',
                text: `Preview receipt verification failed: ${verification.message ?? verification.error}`,
              },
            ],
            isError: true,
          }
        }

        if (!verification.receipt.commands || verification.receipt.commands.length === 0) {
          return {
            content: [{ type: 'text', text: 'Preview receipt contains no staged commands' }],
            isError: true,
          }
        }

        const results: CommandResult[] = []
        // Hoisted so the narrowing on `verification.receipt` survives into the
        // map callback below.
        const verifiedReceiptId = verification.receipt.receiptId
        // One slot per staged POSITION of the verified receipt (R7-F1). The
        // receipt id comes from the verified record, not the caller's string, so
        // the slot a replay lands on is chosen by the server either way.
        const executionKeys = await Promise.all(
          verification.receipt.commands.map((_, index) =>
            mcpExecutionKey(verifiedReceiptId, index)
          )
        )
        if (verification.receipt.commands.length === 1) {
          const stagedCommand = verification.receipt.commands[0]!
          const executionEnvelope: CommandEnvelope = {
            ...stagedCommand,
            dryRun: false,
            previewReceipt: previewReceiptId,
            // Server-owned: a staged envelope that arrived with someone else's
            // key (an HTTP dry-run receipt minted over a keyed envelope) must not
            // decide which ledger slot the MCP execution occupies.
            idempotencyKey: executionKeys[0],
            timestamp: new Date().toISOString(),
          }

          const result = await executeCommand(ctx, executionEnvelope)
          results.push(result)

          if (result.status === 'failed') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      status: 'failed',
                      error: result.error,
                      commandId: result.commandId,
                      results,
                    },
                    null,
                    2
                  ),
                },
              ],
              isError: true,
            }
          }
        } else {
          // Multi-command receipts are executed as a single transaction envelope
          const txEnvelope: CommandEnvelope = {
            type: 'transaction',
            payload: {
              commands: verification.receipt.commands.map((cmd) => ({
                ...cmd,
                dryRun: false,
                previewReceipt: undefined,
              })),
            },
            dryRun: false,
            previewReceipt: previewReceiptId,
            // The saga occupies position 0 of this receipt; `handleTransaction`
            // derives each sub's slot as `<key>:<subIndex>`, so a replay of the
            // same reviewed plan finds the same parent row instead of re-running
            // the committed prefix (R7-F1).
            idempotencyKey: executionKeys[0],
            actor: {
              userId: ctx.actor.userId,
              source: 'ai',
            },
            timestamp: new Date().toISOString(),
          }

          const txResult = await executeCommand(ctx, txEnvelope)
          if (txResult.status === 'failed') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      status: 'failed',
                      error: txResult.error,
                      commandId: txResult.commandId,
                      results: [txResult],
                    },
                    null,
                    2
                  ),
                },
              ],
              isError: true,
            }
          }
          const subResults = (txResult.data?.subResults as CommandResult[] | undefined) ?? [txResult]
          results.push(...subResults)
        }

        // Same resolved scope as mint/verify above: an unscoped MCP caller must
        // not write the consumed flag to the unprefixed key while verify reads
        // the 'global'-prefixed one.
        await markPreviewReceiptConsumed(previewReceiptId, ctx.kv, mcpReceiptScope(ctx))

        const finalData =
          results.length === 1
            ? {
                status: 'success',
                commandId: results[0]?.commandId,
                type: results[0]?.type,
                data: results[0]?.data,
                executedAt: results[0]?.executedAt,
              }
            : {
                status: 'success',
                results,
              }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(finalData),
            },
          ],
        }
      }

      case 'edgecms_search_rag': {
        const query = args.query as string
        if (!query || typeof query !== 'string') {
          return {
            content: [{ type: 'text', text: 'Error: query is required for edgecms_search_rag' }],
            isError: true,
          }
        }
        const tenantId = ctx.tenantScope ?? 'global'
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

        return {
          content: [{ type: 'text', text: JSON.stringify(results) }],
        }
      }

      default:
        return {
          content: [{ type: 'text', text: `Unknown MCP tool: ${name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `Tool execution failed: ${message}` }],
      isError: true,
    }
  }
}

/**
 * Handles incoming JSON-RPC 2.0 requests according to Model Context Protocol specification.
 */
export async function processMcpMessage(
  ctx: CommandContext,
  request: McpJsonRpcRequest
): Promise<McpJsonRpcResponse> {
  // Ticket 48 (W1 F5): a JSON `null`/non-object body from an authenticated
  // caller must surface as JSON-RPC -32600, not a destructure TypeError 500.
  if (!request || typeof request !== 'object') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: 'Invalid Request: body must be a JSON-RPC object',
      },
    }
  }
  const { id = null, method, params: rawParams = {} } = request
  const params: Record<string, unknown> =
    rawParams && typeof rawParams === 'object'
      ? (rawParams as Record<string, unknown>)
      : {}

  switch (method) {
    case 'initialize': {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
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
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: mcpMutationAllowed(ctx)
            ? MCP_TOOLS
            : MCP_TOOLS.filter((toolDef) => !MCP_MUTATION_TOOLS.has(toolDef.name)),
        },
      }
    }

    case 'tools/call': {
      const toolName = params.name as string
      const toolArgs = (params.arguments as Record<string, unknown>) || {}
      if (!toolName) {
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
