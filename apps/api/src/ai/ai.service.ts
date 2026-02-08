import { generateText, tool } from 'ai'
import { type CommandContext, executeCommand } from '@/commands/engine'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { incrementMetric } from '@/observability/metrics'
import type { CommandEnvelope, CommandResult } from '@/shared/schemas/commands'
import { arktypeToZod } from './adapters/arktype-to-zod'
import { aiRepository } from './ai.repository'
import { buildSystemPrompt } from './prompts/system'
import { AI_TOOLS } from './prompts/tools'
import { hashPrompt, logAIRequest } from './gateway/ai-gateway.service'
import { getModel } from './providers/registry'
import { inferTierForPrompt } from './router/model-router'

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
    tenantSlug?: string
    requestIntent?: string
    routeClass?: string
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
  const { prompt, context, metadata, env, db } = options

  // Step 1: Build context pack
  const contextPack = await aiRepository.buildContextPack(db, {
    collectionSlug: context?.collectionSlug,
    entryId: context?.entryId,
    locale: 'en',
  })

  // Step 2: Build system prompt with context
  const systemPrompt = buildSystemPrompt({
    collections: contextPack.collections,
    currentLocale: contextPack.locale,
    tenantContext: contextPack.tenant,
  })

  // Step 3: Convert ArkType tool schemas to Zod
  const tools: Record<string, ReturnType<typeof tool<unknown, never>>> = {}
  for (const [commandType, toolDef] of Object.entries(AI_TOOLS)) {
    const zodSchema = arktypeToZod(toolDef.parameters)
    tools[commandType] = tool({
      description: toolDef.description,
      inputSchema: zodSchema,
    })
  }

  // Step 4: Select model tier based on inferred request complexity.
  const tier = inferTierForPrompt(prompt)
  const model = getModel(tier, env, metadata)

  // Step 5: Call Vercel AI SDK generateText() with tools
  const result = await generateText({
    model,
    system: systemPrompt,
    prompt,
    tools,
  })

  logAIRequest({
    promptHash: hashPrompt(prompt),
    modelName: 'tier-selected',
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
          if (!AI_TOOLS[toolCall.toolName as keyof typeof AI_TOOLS]) {
            throw new Error(`Unknown tool call: ${toolCall.toolName}`)
          }

          // Validate the tool arguments against the ArkType schema
          const toolDef = AI_TOOLS[toolCall.toolName as keyof typeof AI_TOOLS]
          // oxlint-disable-next-line lint/suspicious/noExplicitAny: Tool call args are dynamic
          const validationResult = toolDef.parameters((toolCall as any).args)

          // oxlint-disable-next-line lint/suspicious/noExplicitAny: ArkType validation result is dynamic
          if (validationResult instanceof Error || (validationResult as any).problems) {
            throw new Error(
              `Invalid tool arguments for ${toolCall.toolName}: ${
                validationResult instanceof Error
                  ? validationResult.message
                  : // oxlint-disable-next-line lint/suspicious/noExplicitAny: ArkType validation result is dynamic
                    JSON.stringify((validationResult as any).problems)
              }`
            )
          }

          // Construct command envelope
          const envelope: CommandEnvelope = {
            type: toolCall.toolName as CommandEnvelope['type'],
            // oxlint-disable-next-line lint/suspicious/noExplicitAny: Tool call args are dynamic
            payload: (toolCall as any).args as Record<string, unknown>,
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

  // Step 7: Extract explanation from AI response text
  const explanation = result.text || 'Commands generated successfully.'

  return {
    commands,
    explanation,
  }
}

export async function executeGeneratedCommands(options: {
  prompt: string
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
}): Promise<ExecuteGeneratedCommandsResult> {
  const { prompt, context, dryRun, userId, env, db, kv, metadata } = options
  const { commands, explanation } = await generateCommands({
    prompt,
    context,
    metadata,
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

  if (dryRun) {
    incrementMetric('ai_command_runs_total', { status: 'dry_run' })
    return { commands: enrichedCommands, explanation, status: 'dry_run' }
  }

  const executionContext: CommandContext = {
    db,
    actor: { userId, source: 'ai' },
    kv,
  }

  const results: CommandResult[] = []
  for (const envelope of enrichedCommands) {
    const result = await executeCommand(executionContext, envelope)
    results.push(result)
    if (result.status === 'failed') {
      incrementMetric('ai_command_runs_total', { status: 'failed' })
      return { commands: enrichedCommands, explanation, results, status: 'failed' }
    }
  }

  incrementMetric('ai_command_runs_total', { status: 'success' })
  return { commands: enrichedCommands, explanation, results, status: 'success' }
}
