/**
 * Regression tests: AI prompt length cap at the service choke point.
 *
 * `generateCommands` throws before plugin hooks, context building, or any
 * model call when the prompt exceeds MAX_AI_PROMPT_CHARS, so every caller
 * (REST command/workflow routes, MCP, workflow templates) inherits the cap.
 */

import { describe, expect, it, mock } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { MAX_AI_PROMPT_CHARS } from '../../ai/prompt-limits'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { generateCommands } = await import(`../../ai/ai.service?bypass=${Date.now()}`)

describe('AI prompt length cap', () => {
  it('refuses a prompt over the cap before touching db/env', async () => {
    await expect(
      generateCommands({
        prompt: 'x'.repeat(MAX_AI_PROMPT_CHARS + 1),
        env: {} as Env,
        db: {} as Database,
      })
    ).rejects.toThrow(`Prompt exceeds maximum length of ${MAX_AI_PROMPT_CHARS} characters`)
  })

  it('refuses a vastly oversized prompt with the same cap message', async () => {
    await expect(
      generateCommands({
        prompt: 'y'.repeat(5_000_000),
        env: {} as Env,
        db: {} as Database,
      })
    ).rejects.toThrow(/exceeds maximum length/)
  })
})
