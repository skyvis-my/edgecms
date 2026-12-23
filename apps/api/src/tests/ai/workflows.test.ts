import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

const { runWorkflow } = (await import(`../../ai/workflows/workflow-engine`)) as any

describe('AI workflows', () => {
  // R15 P1-8: workflows surface the generated commands verbatim; empty
  // generation fails instead of substituting sample-ID fallbacks.
  it('bulk update workflow produces bulkUpdate command', async () => {
    const generated = { type: 'bulkUpdate' } as unknown as CommandEnvelope
    const result = await runWorkflow(
      'bulk_update',
      { prompt: 'Publish all draft entries in this collection.' },
      { env: {} as Env, db: {} as Database },
      {
        generateCommands: vi.fn().mockResolvedValue({
          commands: [generated],
          explanation: 'Generated bulk update.',
        }),
      }
    )

    expect(
      result.commands.some((command: CommandEnvelope) => command.type === 'bulkUpdate')
    ).toBe(true)
  })

  it('transaction builder workflow produces transaction command', async () => {
    const generated = { type: 'transaction' } as unknown as CommandEnvelope
    const result = await runWorkflow(
      'transaction_builder',
      { prompt: 'Create entry and publish immediately as one transaction.' },
      { env: {} as Env, db: {} as Database },
      {
        generateCommands: vi.fn().mockResolvedValue({
          commands: [generated],
          explanation: 'Generated transaction.',
        }),
      }
    )

    expect(
      result.commands.some((command: CommandEnvelope) => command.type === 'transaction')
    ).toBe(true)
  })
})
