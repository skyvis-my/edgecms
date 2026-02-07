import { generateText } from 'ai'
import type { z } from 'zod'
import type { Database } from '@/database/db'
import type { Env } from '@/main'
import type { CommandEnvelope } from '@/shared/schemas/commands'
import { arktypeToZod } from './adapters/arktype-to-zod'
import { buildContextPack } from './context/context-builder'
import { buildSystemPrompt } from './prompts/system'
import { AI_TOOLS } from './prompts/tools'
import { getModel } from './providers/registry'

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
  env: Env
  db: Database
}

export interface GenerateCommandsResult {
  commands: CommandEnvelope[]
  explanation: string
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
  const { prompt, context, env, db: _db } = options

  // Step 1: Build context pack
  // TODO: In a real implementation, fetch collections from the database
  // For now, we use an empty array to establish the structure
  const contextPack = buildContextPack({
    collections: [],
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
  const tools: Record<string, { description: string; parameters: z.ZodTypeAny }> = {}
  for (const [commandType, toolDef] of Object.entries(AI_TOOLS)) {
    const zodSchema = arktypeToZod(toolDef.parameters)
    tools[commandType] = {
      description: toolDef.description,
      parameters: zodSchema,
    }
  }

  // Step 4: Select model (use 'mid' tier for command generation)
  const model = getModel('mid', env)

  // Step 5: Call Vercel AI SDK generateText() with tools
  const result = await generateText({
    model,
    system: systemPrompt,
    prompt,
    tools,
    maxToolRoundtrips: 5, // Allow multi-step tool calling for complex requests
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
          // biome-ignore lint/suspicious/noExplicitAny: Tool call args are dynamic
          const validationResult = toolDef.parameters((toolCall as any).args)

          // biome-ignore lint/suspicious/noExplicitAny: ArkType validation result is dynamic
          if (validationResult instanceof Error || (validationResult as any).problems) {
            throw new Error(
              `Invalid tool arguments for ${toolCall.toolName}: ${
                validationResult instanceof Error
                  ? validationResult.message
                  : // biome-ignore lint/suspicious/noExplicitAny: ArkType validation result is dynamic
                    JSON.stringify((validationResult as any).problems)
              }`
            )
          }

          // Construct command envelope
          const envelope: CommandEnvelope = {
            type: toolCall.toolName as CommandEnvelope['type'],
            // biome-ignore lint/suspicious/noExplicitAny: Tool call args are dynamic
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
