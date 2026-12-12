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

type AiToolCallLike = { toolName: string; args?: unknown }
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

  const toolCallArgs = 'args' in toolCall ? toolCall.args : undefined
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
export async function executeGeneratedCommands(options: {
  prompt?: string
  previewReceipt?: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  dryRun?: boolean
  enforcePreviewReceipt?: boolean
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

    const receiptCommands = verification.receipt.commands
    const explanation =
      verification.receipt.explanation ?? 'Executed reviewed preview receipt.'

    if (dryRun) {
      incrementMetric('ai_command_runs_total', { status: 'dry_run' })
      return { commands: receiptCommands, explanation, status: 'dry_run', previewReceipt }
    }

    const executionContext: CommandContext = {
      db,
      actor: { userId, source: 'ai' },
      kv,
      tenantScope: metadata?.tenantId,
      hostHooks: options.commandHooks,
      requestMeta: {
        requestId: hookContext?.requestId,
        pathname: hookContext?.pathname,
        method: hookContext?.method,
      },
    }

    const results: CommandResult[] = []
    for (const envelope of receiptCommands) {
      const envelopeToRun =
        receiptCommands.length > 1
          ? { ...envelope, previewReceipt: undefined }
          : envelope
      const result = await executeCommand(executionContext, envelopeToRun)
      results.push(result)
      if (result.status === 'failed') {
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

  const enrichedCommands: CommandEnvelope[] = commands.map((cmd) => ({
    ...cmd,
    actor: {
      ...cmd.actor,
      userId,
    },
  }))

  const receipt = await createPreviewReceipt({
    commands: enrichedCommands,
    userId,
    tenantId: metadata?.tenantId,
    explanation,
    kv,
  })

  const stagedCommands = receipt.commands

  if (dryRun) {
    incrementMetric('ai_command_runs_total', { status: 'dry_run' })
    return {
      commands: stagedCommands,
      explanation,
      status: 'dry_run',
      previewReceipt: receipt.receiptId,
    }
  }

  const executionContext: CommandContext = {
    db,
    actor: { userId, source: 'ai' },
    kv,
    tenantScope: metadata?.tenantId,
    hostHooks: options.commandHooks,
    requestMeta: {
      requestId: hookContext?.requestId,
      pathname: hookContext?.pathname,
      method: hookContext?.method,
    },
  }

  const results: CommandResult[] = []
  for (const envelope of stagedCommands) {
    const result = await executeCommand(executionContext, envelope)
    results.push(result)
    if (result.status === 'failed') {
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
