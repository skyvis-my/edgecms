import { generateText, jsonSchema, tool } from 'ai'
import { type CommandContext, type CommandHostHooks, executeCommand } from '@/commands/engine'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import type { PluginHookContext } from '@/plugins/plugin-hooks'
import { getLoadedPluginAiTools } from '@/plugins/plugin-loader'
import { pluginRegistry } from '@/plugins/plugin-registry'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { unwrapSchema, SchemaError, type TSchema } from '@/shared/schemas/typebox'
import { deriveAiCommandIdempotencyKey } from '@/shared/utils/idempotency-key'
import { aiRepository } from './ai.repository'
import { MAX_AI_PROMPT_CHARS } from './prompt-limits'
import { buildSystemPrompt } from './prompts/system'
import { AI_TOOLS } from './prompts/tools'
import { hashPrompt, logAIRequest } from './gateway/ai-gateway.service'
import { getModel } from './providers/registry'
import { COMMAND_TIER_MAP, inferTierForPrompt } from './router/model-router'
import {
  runWorkflow,
  type WorkflowResult,
  type WorkflowStep,
} from './workflows/workflow-engine'
import type { WorkflowId } from './workflows/workflow-registry'
import {
  createPreviewReceipt,
  markPreviewReceiptConsumed,
  verifyPreviewReceipt,
} from './preview-receipt.service'


export type AiTokenUsage = { tier: string; inputTokens: number; outputTokens: number }
export type AiUsageListener = (usage: AiTokenUsage) => void

export interface GenerateCommandsOptions {
  prompt: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  metadata?: {
    tenantId?: string
    tenantSlug?: string
    requestIntent?: string
    routeClass?: string
    onUsage?: AiUsageListener
  }
  hookContext?: {
    requestId?: string
    pathname?: string
    method?: string
    dryRun?: boolean
  }
  env: Env
  db: Database
}

export interface GenerateCommandsResult {
  commands: CommandEnvelope[]
  explanation: string
}

export interface ExecuteGeneratedCommandsResult {
  commands: CommandEnvelope[]
  explanation: string
  results?: CommandResult[]
  status: 'dry_run' | 'success' | 'failed'
  previewReceipt?: string
}

export interface RunWorkflowOptions {
  workflow: WorkflowId
  prompt: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  metadata?: GenerateCommandsOptions['metadata']
  hookContext?: {
    requestId?: string
    pathname?: string
    method?: string
    dryRun?: boolean
  }
  env: Env
  db: Database
}

export interface RunWorkflowResult {
  workflow: WorkflowId
  explanation: string
  commands: CommandEnvelope[]
  steps: WorkflowStep[]
}

function resolveAiPluginContext(options: {
  prompt: string
  metadata?: GenerateCommandsOptions['metadata']
  hookContext?: GenerateCommandsOptions['hookContext']
  commandCount?: number
}): PluginHookContext {
  return {
    requestId: options.hookContext?.requestId ?? crypto.randomUUID(),
    pathname: options.hookContext?.pathname ?? '/api/admin/ai/command',
    method: options.hookContext?.method ?? 'POST',
    tenantScope: options.metadata?.tenantId,
    prompt: options.prompt,
    dryRun: options.hookContext?.dryRun ?? false,
    commandCount: options.commandCount,
  }
}

async function runBeforeAiHookSafely(context: PluginHookContext): Promise<void> {
  try {
    await pluginRegistry.execute('beforeAiCommand', context)
  } catch (err) {
    logger.error('plugin_hook_failed', { hook: 'beforeAiCommand', error: err instanceof Error ? err.message : String(err) })
  }
}

type RuntimeAiToolDefinition = {
  name: string
  description: string
  parameters: TSchema
  toCommands: (args: Record<string, unknown>) => Array<{
    type: CommandEnvelope['type']
    payload: Record<string, unknown>
  }>
}

function buildRuntimeAiTools(): RuntimeAiToolDefinition[] {
  const coreTools: RuntimeAiToolDefinition[] = Object.entries(AI_TOOLS).map(([commandType, toolDef]) => ({
    name: commandType,
    description: toolDef.description,
    parameters: toolDef.parameters,
    toCommands: (args) => [
      {
        type: commandType as CommandEnvelope['type'],
        payload: args,
      },
    ],
  }))

  const pluginTools: RuntimeAiToolDefinition[] = getLoadedPluginAiTools().map((toolDef) => ({
    name: toolDef.name,
    description: toolDef.description,
    parameters: toolDef.parameters,
    toCommands: toolDef.toCommands,
  }))

  const toolsByName = new Map<string, RuntimeAiToolDefinition>()
  for (const toolDef of [...coreTools, ...pluginTools]) {
    if (toolsByName.has(toolDef.name)) continue
    toolsByName.set(toolDef.name, toolDef)
  }
  return [...toolsByName.values()]
}

type AiToolCallLike = { toolName: string; args?: unknown; input?: unknown; invalid?: boolean }
type AiStepLike = { toolCalls?: readonly AiToolCallLike[] | null }

function buildRuntimeToolDefs(
  runtimeToolDefinitions: RuntimeAiToolDefinition[]
): Record<string, ReturnType<typeof tool<unknown, never>>> {
  const tools: Record<string, ReturnType<typeof tool<unknown, never>>> = {}
  for (const toolDef of runtimeToolDefinitions) {
    const rawSchema = unwrapSchema(toolDef.parameters)
    tools[toolDef.name] = tool({
      description: toolDef.description,
      inputSchema: jsonSchema(rawSchema as any),
    })
  }
  return tools
}

function reportAiUsage(
  onUsage: AiUsageListener,
  tier: string,
  result: { usage?: { inputTokens?: number; outputTokens?: number }; totalUsage?: { inputTokens?: number; outputTokens?: number } }
): void {
  const usage = result.totalUsage ?? result.usage
  try {
    onUsage({
      tier,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
    })
  } catch {
  }
}

function assertToolArgumentsValid(
  toolDefinition: RuntimeAiToolDefinition,
  toolName: string,
  toolCallArgs: unknown
): void {
  if (typeof toolDefinition.parameters !== 'function') return

  const validationResult = (toolDefinition.parameters as (data: unknown) => unknown)(toolCallArgs)
  if (validationResult instanceof SchemaError) {
    throw new Error(`Invalid tool arguments for ${toolName}: ${validationResult.toString()}`)
  }
  if (typeof validationResult !== 'object' || validationResult === null) return

  const errRecord = validationResult as {
    problems?: Array<{ message?: string }>
    issues?: Array<{ message?: string }>
  }
  const issueList = errRecord.problems ?? errRecord.issues
  if (!issueList || issueList.length === 0) return

  const message = issueList.map((item) => item.message ?? 'Validation failed').join(', ')
  throw new Error(`Invalid tool arguments for ${toolName}: ${message}`)
}

function toolCallToEnvelopes(
  toolCall: AiToolCallLike,
  toolsByName: ReadonlyMap<string, RuntimeAiToolDefinition>,
  timestamp: string
): CommandEnvelope[] {
  const toolDefinition = toolsByName.get(toolCall.toolName)
  if (!toolDefinition) {
    throw new Error(`Unknown tool call: ${toolCall.toolName}`)
  }

  // R21 P1-05: AI SDK v6 tool calls carry `input`, not `args` (SAAS shape).
  if (toolCall.invalid) {
    throw new Error(`Invalid tool arguments for ${toolCall.toolName}`)
  }
  const toolCallArgs = Object.prototype.hasOwnProperty.call(toolCall, 'input')
    ? toolCall.input
    : toolCall.args
  if (!toolCallArgs || typeof toolCallArgs !== 'object' || Array.isArray(toolCallArgs)) {
    throw new Error(`Invalid tool arguments for ${toolCall.toolName}`)
  }
  assertToolArgumentsValid(toolDefinition, toolCall.toolName, toolCallArgs)

  const toolArgs =
    typeof toolCallArgs === 'object' && toolCallArgs !== null
      ? (toolCallArgs as Record<string, unknown>)
      : {}

  return toolDefinition
    .toCommands(toolArgs)
    .map((mappedCommand) => ({
      type: mappedCommand.type,
      payload: mappedCommand.payload,
      actor: {
        userId: '', // Will be set by the controller from authenticated user
        source: 'ai',
      },
      timestamp,
    }))
}

function collectCommandsFromSteps(
  steps: readonly AiStepLike[] | undefined | null,
  toolsByName: ReadonlyMap<string, RuntimeAiToolDefinition>,
  timestamp: string
): CommandEnvelope[] {
  const commands: CommandEnvelope[] = []
  for (const step of steps ?? []) {
    for (const toolCall of step.toolCalls ?? []) {
      commands.push(...toolCallToEnvelopes(toolCall, toolsByName, timestamp))
    }
  }
  return commands
}

// fallow-ignore-next-line unused-export
export async function generateCommands(
  options: GenerateCommandsOptions
): Promise<GenerateCommandsResult> {
  const { prompt, context, metadata, hookContext, env, db } = options
  // Choke-point cap: every REST/MCP/workflow prompt funnels through here.
  // Refused before plugin hooks or context building see the oversized text.
  if (prompt.length > MAX_AI_PROMPT_CHARS) {
    throw new Error(`Prompt exceeds maximum length of ${MAX_AI_PROMPT_CHARS} characters`)
  }
  await runBeforeAiHookSafely(resolveAiPluginContext({ prompt, metadata, hookContext }))

  const inferredTier = inferTierForPrompt(prompt)
  const tier = inferredTier === 'heavy' && env.AI_ALLOW_HEAVY !== '1' ? 'mid' : inferredTier
  // Only narrow explicit, simple scoped edits. Discovery, workflows and
  // ambiguous prompts retain the full set of schemas and tools.
  const scopedEdit = tier === 'nano' && context?.collectionSlug &&
    /^\s*(?:create|update|edit|delete|publish|unpublish)\b/i.test(prompt) &&
    !/\b(?:all|multiple|every|link|unlink|across|then|and|tomorrow|later|on|at|each|batch)\b/i.test(prompt)
  const contextPack = await aiRepository.buildContextPack(db, {
    collectionSlug: scopedEdit ? context.collectionSlug : undefined,
    tenantId: metadata?.tenantId,
    locale: 'en',
  })

  const systemPrompt = buildSystemPrompt({
    collections: contextPack.collections,
    currentLocale: contextPack.locale,
    tenantContext: contextPack.tenant,
  })

  const runtimeToolDefinitions = buildRuntimeAiTools().filter(({ name }) => {
    if (!scopedEdit || !Object.prototype.hasOwnProperty.call(AI_TOOLS, name)) return true
    return name === 'updateSingleton' || COMMAND_TIER_MAP[name as keyof typeof AI_TOOLS] === 'nano'
  })
  const runtimeToolDefinitionByName = new Map(
    runtimeToolDefinitions.map((toolDef) => [toolDef.name, toolDef] as const)
  )
  const tools = buildRuntimeToolDefs(runtimeToolDefinitions)

  const model = getModel(tier, env, metadata)

  // Bound spend: per-tier output caps, no SDK retries under the failover
  // proxy, temperature 0 so gateway exact-match caching can hit on repeats.
  const maxOutputTokens = tier === 'heavy' ? 4096 : tier === 'mid' ? 2048 : 1024
  const result = await generateText({
    model,
    system: systemPrompt,
    prompt,
    tools,
    temperature: 0,
    maxOutputTokens,
    maxRetries: 0,
    // R10 P2-44: bound the provider call (MAIN parity).
    abortSignal: AbortSignal.timeout(30_000),
  })

  if (metadata?.onUsage) {
    reportAiUsage(metadata.onUsage, tier, result)
  }

  logAIRequest({
    promptHash: hashPrompt(prompt),
    modelName: 'tier-selected',
    promptTokens: result.usage?.inputTokens,
    completionTokens: result.usage?.outputTokens,
    totalTokens: result.usage?.totalTokens,
    tenantId: metadata?.tenantId,
    tenantSlug: metadata?.tenantSlug,
    requestIntent: metadata?.requestIntent,
    commandTier: tier,
    routeClass: metadata?.routeClass,
    routeId: env.AI_GATEWAY_ROUTE_ID,
    guardrailsProfileId: env.AI_GATEWAY_GUARDRAILS_PROFILE_ID,
    timestamp: new Date().toISOString(),
  })

  const commands = collectCommandsFromSteps(
    result.steps,
    runtimeToolDefinitionByName,
    new Date().toISOString()
  )

  const explanation = result.text || 'Commands generated successfully.'

  return {
    commands,
    explanation,
  }
}

// fallow-ignore-next-line complexity

/** R9 P1-09 (MAIN parity): server-owned AI actor + sub-command field strip. */
function serverAiActor(userId: string): CommandEnvelope['actor'] {
  return { userId, source: 'ai' }
}

const SERVER_OWNED_SUB_FIELDS = {
  dryRun: undefined,
  idempotencyKey: undefined,
  previewReceipt: undefined,
  transactionId: undefined,
} satisfies Partial<CommandEnvelope>

/**
 * Rebuild an envelope so its actor — and, for `transaction`, the actors of
 * the sub-envelopes inside `payload.commands` — are the server's. Model-set
 * sub actors were hashed into the preview receipt and then denied by the
 * engine (sub != parent), so fork AI transactions could never execute.
 */
function withServerActor(command: CommandEnvelope, userId: string): CommandEnvelope {
  const actor = serverAiActor(userId)
  const payload = command.payload as { commands?: unknown } | undefined
  if (command.type !== 'transaction' || !Array.isArray(payload?.commands)) {
    return { ...command, actor }
  }
  return {
    ...command,
    actor,
    payload: {
      ...payload,
      commands: (payload.commands as CommandEnvelope[]).map((sub) => ({
        ...sub,
        ...SERVER_OWNED_SUB_FIELDS,
        actor,
      })),
    },
  }
}

export async function executeGeneratedCommands(options: {
  prompt?: string
  previewReceipt?: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  dryRun?: boolean
  enforcePreviewReceipt?: boolean
  actorTenantId?: string
  actorTenantRole?: string
  executionCtx?: CommandContext['executionCtx']
  actorSuperAdminByEmail?: boolean
  userId: string
  env: Env
  db: Database
  kv: KVNamespace
  metadata?: GenerateCommandsOptions['metadata']
  hookContext?: GenerateCommandsOptions['hookContext']
  commandHooks?: CommandHostHooks
}): Promise<ExecuteGeneratedCommandsResult> {
  const { prompt, previewReceipt, context, dryRun, enforcePreviewReceipt, userId, env, db, kv, metadata, hookContext } = options

  if (enforcePreviewReceipt && !dryRun && !previewReceipt) {
    throw new Error('Execution of AI commands requires a previewReceipt from a prior dryRun')
  }

  if (previewReceipt) {
    const verification = await verifyPreviewReceipt({
      receiptId: previewReceipt,
      userId,
      tenantId: metadata?.tenantId,
      kv,
    })

    if (!verification.valid || !verification.receipt) {
      throw new Error(
        `Preview receipt verification failed: ${verification.message ?? 'Invalid receipt'}`
      )
    }

    // R23 P3-05 (MAIN parity): re-own staged envelope actors at replay —
    // a receipt binds userId/tenant but not actor.source, so whatever
    // source was staged must not decide engine RBAC gating.
    const receiptCommands = verification.receipt.commands.map((cmd) =>
      withServerActor(cmd, userId)
    )
    const explanation =
      verification.receipt.explanation ?? 'Executed reviewed preview receipt.'

    // R10 P2-47: omitted dryRun previews; only explicit false executes.
    if (dryRun !== false) {
      incrementMetric('ai_command_runs_total', { status: 'dry_run' })
      return { commands: receiptCommands, explanation, status: 'dry_run', previewReceipt }
    }

    const executionContext: CommandContext = {
      db, kv, env,
      executionCtx: options.executionCtx,
      actorSuperAdminByEmail: options.actorSuperAdminByEmail,
      actor: { userId, source: 'ai' },
      actorTenantId: options.actorTenantId,
      actorTenantRole: options.actorTenantRole,
      tenantScope: metadata?.tenantId,
      syncChannel: metadata?.tenantId ?? 'global',
      hostHooks: options.commandHooks,
      requestMeta: {
        requestId: hookContext?.requestId,
        pathname: hookContext?.pathname,
        method: hookContext?.method,
      },
    }

    const results: CommandResult[] = []
    const executionKeys = await Promise.all(
      receiptCommands.map((_, index) => deriveAiCommandIdempotencyKey(previewReceipt, index))
    )
    for (const [index, envelope] of receiptCommands.entries()) {
      // Multi-command: strip the batch receipt per command (carried as
      // transactionId correlation so the engine's ai-source receipt gate
      // exempts sub-commands) and stamp the positional server-owned
      // idempotency key (MAIN parity, R7-F1).
      // R9 P1-10 (MAIN parity): force real execution — receipt commands
      // staged from a dry-run preview carry dryRun:true, which used to
      // return status 'dry_run' here and be reported as success (receipt
      // burned, nothing applied).
      const envelopeToRun =
        receiptCommands.length > 1
          ? { ...envelope, dryRun: false, previewReceipt: undefined, transactionId: previewReceipt, idempotencyKey: executionKeys[index] }
          : { ...envelope, dryRun: false, previewReceipt, idempotencyKey: executionKeys[index] }
      const result = await executeCommand(executionContext, envelopeToRun)
      results.push(result)
      if (result.status !== 'success') {
        // Spend the receipt only once a prefix has persisted: leaving it
        // live then would let a replay duplicate applied commands. A
        // failure before any success persisted nothing, so the same
        // receipt stays retryable (positional keys guard the prefix).
        const completedCommands = (
          result.data as { completedCommands?: unknown } | undefined
        )?.completedCommands
        if (
          results.slice(0, -1).some((r) => r.status === 'success') ||
          (typeof completedCommands === 'number' && completedCommands > 0)
        ) {
          await markPreviewReceiptConsumed(previewReceipt, kv, metadata?.tenantId)
        }
        incrementMetric('ai_command_runs_total', { status: 'failed' })
        return {
          commands: receiptCommands,
          explanation,
          results,
          status: 'failed',
          previewReceipt,
        }
      }
    }

    await markPreviewReceiptConsumed(previewReceipt, kv, metadata?.tenantId)

    incrementMetric('ai_command_runs_total', { status: 'success' })
    return {
      commands: receiptCommands,
      explanation,
      results,
      status: 'success',
      previewReceipt,
    }
  }

  if (!prompt) {
    throw new Error('Either prompt or previewReceipt must be provided')
  }

  const { commands, explanation } = await generateCommands({
    prompt,
    context,
    metadata,
    hookContext: {
      ...hookContext,
      dryRun,
    },
    env,
    db,
  })

  // R9 P1-09: re-own actors recursively (subs included) + strip sub fields.
  const enrichedCommands: CommandEnvelope[] = commands.map((cmd) => withServerActor(cmd, userId))

  const receipt = await createPreviewReceipt({
    commands: enrichedCommands,
    userId,
    tenantId: metadata?.tenantId,
    explanation,
    kv,
  })

  const stagedCommands = receipt.commands

  // R10 P2-47: omitted dryRun previews; only explicit false executes.
  if (dryRun !== false) {
    incrementMetric('ai_command_runs_total', { status: 'dry_run' })
    return {
      commands: stagedCommands,
      explanation,
      status: 'dry_run',
      previewReceipt: receipt.receiptId,
    }
  }

  const executionContext: CommandContext = {
    db, kv, env,
    executionCtx: options.executionCtx,
    actorSuperAdminByEmail: options.actorSuperAdminByEmail,
    actor: { userId, source: 'ai' },
    actorTenantId: options.actorTenantId,
    actorTenantRole: options.actorTenantRole,
    tenantScope: metadata?.tenantId,
    syncChannel: metadata?.tenantId ?? 'global',
    hostHooks: options.commandHooks,
    requestMeta: {
      requestId: hookContext?.requestId,
      pathname: hookContext?.pathname,
      method: hookContext?.method,
    },
  }

  // R25 A03 (MAIN parity): the fresh leg must stamp the minted receipt,
  // derive positional idempotency keys, treat ANY non-success (incl. a
  // stray dry_run) as batch failure, and spend the receipt once a prefix
  // persisted — the replay leg above already did all of this.
  const results: CommandResult[] = []
  const executionKeys = await Promise.all(
    stagedCommands.map((_, index) => deriveAiCommandIdempotencyKey(receipt.receiptId, index))
  )
  for (const [index, envelope] of stagedCommands.entries()) {
    const envelopeToRun =
      stagedCommands.length > 1
        ? { ...envelope, dryRun: false, previewReceipt: undefined, transactionId: receipt.receiptId, idempotencyKey: executionKeys[index] }
        : { ...envelope, dryRun: false, previewReceipt: receipt.receiptId, idempotencyKey: executionKeys[index] }
    const result = await executeCommand(executionContext, envelopeToRun)
    results.push(result)
    if (result.status !== 'success') {
      const completedCommands = (
        result.data as { completedCommands?: unknown } | undefined
      )?.completedCommands
      const persistedPrefix =
        results.slice(0, -1).some((r) => r.status === 'success') ||
        (typeof completedCommands === 'number' && completedCommands > 0)
      if (persistedPrefix) {
        await markPreviewReceiptConsumed(receipt.receiptId, kv, metadata?.tenantId)
      }
      incrementMetric('ai_command_runs_total', { status: 'failed' })
      return {
        commands: stagedCommands,
        explanation,
        results,
        status: 'failed',
        previewReceipt: receipt.receiptId,
      }
    }
  }

  await markPreviewReceiptConsumed(receipt.receiptId, kv, metadata?.tenantId)

  incrementMetric('ai_command_runs_total', { status: 'success' })
  return {
    commands: stagedCommands,
    explanation,
    results,
    status: 'success',
    previewReceipt: receipt.receiptId,
  }
}

export async function runAiWorkflow(options: RunWorkflowOptions): Promise<RunWorkflowResult> {
  const workflowResult: WorkflowResult = await runWorkflow(
    options.workflow,
    {
      prompt: options.prompt,
      context: options.context,
    },
    {
      env: options.env,
      db: options.db,
      metadata: options.metadata,
    },
    {
      generateCommands: (generateOptions) =>
        generateCommands({
          ...generateOptions,
          hookContext: options.hookContext,
        }),
    }
  )

  return workflowResult
}
