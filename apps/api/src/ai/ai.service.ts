import { generateText, jsonSchema, tool } from 'ai'
import { type CommandContext, executeCommand } from '@/commands/engine'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric, observeMetric } from '@/observability/metrics'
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

/**
 * AI Service for Command Generation
 *
 * Orchestrates the AI workflow to convert natural language into structured commands:
 * 1. Build context pack from collection schemas and optional entry data
 * 2. Generate system prompt with context
 * 3. Convert ArkType tool schemas to Zod for AI SDK
 * 4. Select appropriate model (uses 'mid' tier for command generation)
 * 5. Call Vercel AI SDK generateText() with tools
 * 6. Parse AI tool calls into validated command envelopes
 * 7. Return commands with natural language explanation
 */

export interface GenerateCommandsOptions {
  prompt: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  metadata?: {
    tenantId?: string
    actorTenantRole?: string
    tenantSlug?: string
    requestIntent?: string
    routeClass?: string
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
  metadata?: {
    tenantId?: string
    actorTenantRole?: string
    tenantSlug?: string
    requestIntent?: string
    routeClass?: string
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

/**
 * Generate structured commands from natural language input.
 *
 * Uses AI to interpret user intent and produce validated command envelopes
 * that can be executed through the command engine.
 *
 * @param options - Configuration including prompt, optional context, and environment
 * @returns Commands array and explanation of what the AI will do
 * @throws Error if AI provider is not configured or generation fails
 */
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

  // Step 1: Build context pack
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

  // Step 2: Build system prompt with context
  const systemPrompt = buildSystemPrompt({
    collections: contextPack.collections,
    currentLocale: contextPack.locale,
    tenantContext: contextPack.tenant,
  })

  // Step 3: Convert ArkType tool schemas to Zod
  const runtimeToolDefinitions = buildRuntimeAiTools().filter(({ name }) => {
    if (!scopedEdit || !Object.prototype.hasOwnProperty.call(AI_TOOLS, name)) return true
    return name === 'updateSingleton' || COMMAND_TIER_MAP[name as keyof typeof AI_TOOLS] === 'nano'
  })
  const runtimeToolDefinitionByName = new Map(
    runtimeToolDefinitions.map((toolDef) => [toolDef.name, toolDef] as const)
  )
  const tools: Record<string, ReturnType<typeof tool<unknown, never>>> = {}
  for (const toolDef of runtimeToolDefinitions) {
    const rawSchema = unwrapSchema(toolDef.parameters)
    tools[toolDef.name] = tool({
      description: toolDef.description,
      inputSchema: jsonSchema(rawSchema as any),
    })
  }

  // Step 4: Select model tier based on inferred request complexity.
  const model = getModel(tier, env, metadata)

  // Step 5: Call Vercel AI SDK generateText() with tools.
  // Bound cost/latency: per-tier output caps (nano extraction never needs
  // 4096), no SDK retries stacked under the failover proxy, temperature 0 so
  // the gateway exact-match cache can actually hit on agent-loop repeats.
  const maxOutputTokens = tier === 'heavy' ? 4096 : tier === 'mid' ? 2048 : 1024
  const result = await generateText({
    model,
    system: systemPrompt,
    prompt,
    tools,
    temperature: 0,
    maxOutputTokens,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(30_000),
  })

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

  // Step 6: Parse AI tool calls into command envelopes
  const commands: CommandEnvelope[] = []
  const now = new Date().toISOString()

  // Extract tool calls from all steps (if present)
  if (result.steps) {
    for (const step of result.steps) {
      if (step.toolCalls) {
        for (const toolCall of step.toolCalls) {
          // Validate that the tool call corresponds to a known command type
          const toolDefinition = runtimeToolDefinitionByName.get(toolCall.toolName)
          if (!toolDefinition) {
            throw new Error(`Unknown tool call: ${toolCall.toolName}`)
          }

          const toolCallArgs =
            'args' in toolCall ? (toolCall as { args: unknown }).args : undefined

          // Validate the tool arguments against the tool schema/validator
          if (typeof toolDefinition.parameters === 'function') {
            const validationResult = (toolDefinition.parameters as (data: unknown) => unknown)(toolCallArgs)
            if (validationResult instanceof SchemaError) {
              throw new Error(`Invalid tool arguments for ${toolCall.toolName}: ${validationResult.toString()}`)
            }
            if (typeof validationResult === 'object' && validationResult !== null) {
              const errRecord = validationResult as {
                problems?: Array<{ message?: string }>
                issues?: Array<{ message?: string }>
              }
              const issueList = errRecord.problems ?? errRecord.issues
              if (issueList && issueList.length > 0) {
                const message = issueList.map((item) => item.message ?? 'Validation failed').join(', ')
                throw new Error(`Invalid tool arguments for ${toolCall.toolName}: ${message}`)
              }
            }
          }

          const toolArgs =
            typeof toolCallArgs === 'object' && toolCallArgs !== null
              ? (toolCallArgs as Record<string, unknown>)
              : {}
          const mappedCommands = toolDefinition.toCommands(toolArgs)
          for (const mappedCommand of mappedCommands) {
            const envelope: CommandEnvelope = {
              type: mappedCommand.type,
              payload: mappedCommand.payload,
              actor: {
                userId: '', // Will be set by the controller from authenticated user
                source: 'ai',
              },
              timestamp: now,
            }

            commands.push(envelope)
          }
        }
      }
    }
  }

  // Step 7: Extract explanation from AI response text
  const explanation = result.text || 'Commands generated successfully.'

  return {
    commands,
    explanation,
  }
}

/**
 * Server-owned actor for AI-originated envelopes (R2-INT-ACTOR).
 *
 * `actor.source` decides whether the engine authorizes the command at all:
 * `authorizeCommandExecution` (commands/engine.ts:293-296) only RBAC-checks
 * sources in EXECUTOR_GATED_SOURCES = {'admin','ai'} and returns
 * `{ allowed: true }` for anything else. 'sync' and 'scheduler' are valid
 * members of `commandEnvelope.actor.source`
 * (packages/schemas/src/commands.ts:146-166), so a model-claimed machine
 * source passes both the tool-arg validator here and the shared schema — only
 * the server can own this field. The actor is therefore rebuilt from scratch;
 * the incoming `actor` is never spread.
 */
function serverAiActor(userId: string): CommandEnvelope['actor'] {
  return { userId, source: 'ai' }
}

/**
 * Fields a transaction sub-command may never choose for itself.
 *
 * `transaction` is the only AI tool whose arguments are complete command
 * envelopes (prompts/tools/transaction.ts:18 validates against
 * `commandEnvelope`, packages/schemas/src/commands.ts:144-163), and its
 * `toCommands` passes the model's `args` straight into `payload.commands`
 * (ai.service.ts:144-154). Left in place, a model-set `dryRun: true` makes the
 * engine return `dry_run` for that sub — a status the saga used to treat as
 * success, so a transaction could report success having mutated nothing — and a
 * model-set `idempotencyKey` lets two subs fight over one processed_commands
 * slot mid-saga. `previewReceipt`/`transactionId` are this service's and the
 * engine's correlation fields, not the model's.
 */
const SERVER_OWNED_SUB_FIELDS = {
  dryRun: undefined,
  idempotencyKey: undefined,
  previewReceipt: undefined,
  transactionId: undefined,
} satisfies Partial<CommandEnvelope>

/**
 * Rebuild an envelope so its actor — and, for `transaction`, the actors of the
 * sub-envelopes inside `payload.commands` — are the server's.
 *
 * The `transaction` AI tool validates model output against the full
 * `commandEnvelope` schema (prompts/tools/transaction.ts:16-20), so the model
 * emits complete sub-envelopes including their own `actor`. Left untouched
 * those claims are (a) hashed into the preview receipt and (b) rejected by the
 * engine, which normalizes sub-actors to the parent and fails the receipt hash
 * (engine.ts:1280-1345). Normalizing here keeps staged receipts executable.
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

/**
 * R7-F1: one replay slot per POSITION of a reviewed plan.
 *
 * Without a key, `executeSingleCommand`/`handleTransaction` fall back to
 * `crypto.randomUUID()` for the `processed_commands` id (engine.ts:1287 and the
 * equivalent in `handleTransaction`), so the ledger can never recognise a
 * re-execution of the same plan: after the KV write that marks a preview receipt
 * consumed is lost (or is simply invisible to another isolate —
 * `consumeReceiptSafely`/`markPreviewReceiptConsumed` are best-effort and the
 * saga has no rollback), the retry re-runs the commands that already committed
 * and duplicates their side effects.
 *
 * The key is `(receiptId, index)` and NOT a content hash, for two reasons:
 *  - two legitimately identical suggestions in one reviewed plan must BOTH apply
 *    (r6y-apply-replay.test.ts pins the equivalent invariant for the import
 *    lane), and a content key would answer the second slot from the first's
 *    ledger row and silently drop an approved mutation;
 *  - the import lane's apply cursor already hashes SET/ROW identity, so a
 *    content-derived AI key risks colliding with that namespace.
 *
 * `receiptId` is server-minted (`rcpt_<uuid>`) and bound to userId + tenant +
 * plan hash by `verifyPreviewReceipt`, so the slot is scoped to the reviewer's
 * own reviewed plan; the derivation goes through the shared
 * `deriveIdempotencyKey` helper so the 128-character ledger bound is enforced
 * (with the engine's `:subIndex` suffix reserved) instead of being silently
 * dropped — a dropped key would make a non-idempotent retry look idempotent.
 *
 * Returns keys only for an EXECUTING run. A preview stays keyless on purpose:
 * `executeSingleCommand`'s dry-run pathway terminalizes whatever key it was
 * given as 'dry_run' (engine.ts:1403 area), so a keyed preview would answer the
 * later apply from the cached diff and mutate nothing.
 */
async function deriveExecutionKeys(receiptId: string, commandCount: number): Promise<string[]> {
  return Promise.all(
    Array.from({ length: commandCount }, (_, index) =>
      deriveAiCommandIdempotencyKey(receiptId, index)
    )
  )
}

export async function executeGeneratedCommands(options: {
  prompt?: string
  previewReceipt?: string
  context?: {
    collectionSlug?: string
    entryId?: string
  }
  dryRun?: boolean
  userId: string
  env: Env
  db: Database
  kv: KVNamespace
  metadata?: GenerateCommandsOptions['metadata']
  hookContext?: GenerateCommandsOptions['hookContext']
  /**
   * Cloudflare execution context for deferred background work (cache purge,
   * frontend revalidation, outbox sweep). Threaded from the controller so
   * engine side effects run via waitUntil instead of detached execution.
   */
  executionCtx?: Pick<ExecutionContext, 'waitUntil'>
}): Promise<ExecuteGeneratedCommandsResult> {
  const { prompt, previewReceipt, context, dryRun, userId, env, db, kv, metadata, hookContext, executionCtx } = options

  // Fail-safe default: execution requires an explicit dryRun:false. Anything
  // else (including an omitted flag) previews only.
  const wantsExecution = dryRun === false

  // When previewReceipt is provided for execution, verify the immutable receipt
  // and execute the exact reviewed commands without re-prompting the LLM.
  if (previewReceipt) {
    const verifyStartedAt = Date.now()
    const verification = await verifyPreviewReceipt({
      receiptId: previewReceipt,
      userId,
      tenantId: metadata?.tenantId,
      kv,
    })
    observeMetric('ai_receipt_verify_duration_seconds', (Date.now() - verifyStartedAt) / 1000)

    if (!verification.valid || !verification.receipt) {
      throw new Error(
        `Preview receipt verification failed: ${verification.message ?? 'Invalid receipt'}`
      )
    }

    // A receipt binds userId and tenant scope (verifyPreviewReceipt) but not
    // `actor.source`, so the replayed envelopes are re-owned here: whatever
    // source was staged when the preview was minted must not decide whether the
    // engine RBAC-gates the command. Receipts minted by this service already
    // carry the server actor, so this is a no-op for the normal flow.
    const receiptCommands = verification.receipt.commands.map((cmd) =>
      withServerActor(cmd, userId)
    )
    const explanation =
      verification.receipt.explanation ?? 'Executed reviewed preview receipt.'

    if (!wantsExecution) {
      incrementMetric('ai_command_runs_total', { status: 'dry_run' })
      return { commands: receiptCommands, explanation, status: 'dry_run', previewReceipt }
    }

    const executionContext: CommandContext = {
      db,
      actor: { userId, source: 'ai' },
      kv,
      env,
      executionCtx,
      tenantScope: metadata?.tenantId,
      actorTenantId: metadata?.tenantId,
      actorTenantRole: metadata?.actorTenantRole,
      requestMeta: {
        requestId: hookContext?.requestId,
        pathname: hookContext?.pathname,
        method: hookContext?.method,
      },
    }

    const results: CommandResult[] = []
    const executionKeys = await deriveExecutionKeys(
      verification.receipt.receiptId,
      receiptCommands.length
    )
    for (const [index, envelope] of receiptCommands.entries()) {
      // In multi-command execution, strip previewReceipt on individual commands
      // so executeCommand does not consume the batch receipt prematurely on command 1.
      // The receipt id is carried as transactionId correlation: the engine exempts
      // transaction sub-commands from the mandatory per-command receipt check
      // because this service already verified the batch receipt above.
      // `idempotencyKey` is server-owned in every branch: positional under the
      // verified receipt, so a replay of this plan answers from the ledger
      // instead of re-applying the committed prefix (R7-F1).
      const envelopeToRun =
        receiptCommands.length > 1
          ? { ...envelope, previewReceipt: undefined, transactionId: previewReceipt, idempotencyKey: executionKeys[index] }
          : { ...envelope, previewReceipt, idempotencyKey: executionKeys[index] }
      const executeStartedAt = Date.now()
      const result = await executeCommand(executionContext, envelopeToRun)
      observeMetric('ai_execute_duration_seconds', (Date.now() - executeStartedAt) / 1000)
      results.push(result)
      // Anything but 'success' ends the batch. The receipt is spent either way:
      // commands before this one already persisted (D1 has no rollback) and
      // their per-command receipts were stripped above, so leaving the batch
      // receipt live would let a replay duplicate the applied commands.
      if (result.status !== 'success') {
        await markPreviewReceiptConsumed(previewReceipt, kv, metadata?.tenantId)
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

  const generateStartedAt = Date.now()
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
  observeMetric('ai_generate_duration_seconds', (Date.now() - generateStartedAt) / 1000)

  // Model-generated output is never trusted to describe who is calling:
  // `actor` is rebuilt from the authenticated userId (server-controlled) with
  // source 'ai', including sub-envelopes carried inside a transaction payload.
  const enrichedCommands: CommandEnvelope[] = commands.map((cmd) =>
    withServerActor(cmd, userId)
  )

  const receipt = await createPreviewReceipt({
    commands: enrichedCommands,
    userId,
    tenantId: metadata?.tenantId,
    explanation,
    kv,
  })

  const stagedCommands = receipt.commands

  if (!wantsExecution) {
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
    env,
    executionCtx,
    tenantScope: metadata?.tenantId,
    actorTenantId: metadata?.tenantId,
    actorTenantRole: metadata?.actorTenantRole,
    requestMeta: {
      requestId: hookContext?.requestId,
      pathname: hookContext?.pathname,
      method: hookContext?.method,
    },
  }

  const results: CommandResult[] = []
  const executionKeys = await deriveExecutionKeys(receipt.receiptId, stagedCommands.length)
  for (const [index, envelope] of stagedCommands.entries()) {
    // Explicit execution (dryRun:false): every AI envelope must carry the
    // preview receipt minted above so the engine can verify it. For batches,
    // correlate via transactionId to avoid premature receipt consumption.
    // The positional `idempotencyKey` is what makes a retry of THIS reviewed
    // plan land on the same processed_commands slot instead of minting a fresh
    // uuid and re-applying work that already committed (R7-F1).
    const envelopeToRun =
      stagedCommands.length > 1
        ? { ...envelope, previewReceipt: undefined, transactionId: receipt.receiptId, idempotencyKey: executionKeys[index] }
        : { ...envelope, previewReceipt: receipt.receiptId, idempotencyKey: executionKeys[index] }
    const executeStartedAt = Date.now()
    const result = await executeCommand(executionContext, envelopeToRun)
    observeMetric('ai_execute_duration_seconds', (Date.now() - executeStartedAt) / 1000)
    results.push(result)
    // Same rule as the replay path: a non-success outcome ends the batch, and
    // the receipt must not survive it (earlier commands already applied).
    if (result.status !== 'success') {
      await markPreviewReceiptConsumed(receipt.receiptId, kv, metadata?.tenantId)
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
