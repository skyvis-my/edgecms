import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

const { runWorkflow } = (await import(`../../ai/workflows/workflow-engine`)) as any

const sampleCommand = { type: 'bulkUpdateEntries' } as unknown as CommandEnvelope

describe('workflow-engine', () => {
  it('executes multi-step AI workflow and returns generated command set', async () => {
    const generateCommands = vi.fn().mockResolvedValue({
      commands: [sampleCommand],
      explanation: 'Prepared the plan.',
    })

    const result = await runWorkflow(
      'bulk_localization',
      { prompt: 'Translate all title fields to French.' },
      { env: {} as Env, db: {} as Database },
      { generateCommands }
    )

    expect(generateCommands).toHaveBeenCalledTimes(1)
    expect(result.steps).toHaveLength(3)
    expect(result.commands).toEqual([sampleCommand])
    expect(result.explanation).toBe('Prepared the plan.')
  })

  // R15 P1-8: generation failure must fail the workflow, never fall back
  // to sample-ID placeholder commands reported as success.
  it('fails the workflow when generation throws instead of substituting fallbacks', async () => {
    const generateCommands = vi.fn().mockRejectedValue(new Error('model unavailable'))

    await expect(
      runWorkflow(
        'bulk_localization',
        { prompt: 'Translate all title fields to French.' },
        { env: {} as Env, db: {} as Database },
        { generateCommands }
      )
    ).rejects.toThrow('failed to generate commands: model unavailable')
  })

  it('fails the workflow when generation returns zero commands', async () => {
    const generateCommands = vi.fn().mockResolvedValue({
      commands: [] as CommandEnvelope[],
      explanation: 'No direct tool call generated.',
    })

    await expect(
      runWorkflow(
        'bulk_localization',
        { prompt: 'Translate all title fields to French.' },
        { env: {} as Env, db: {} as Database },
        { generateCommands }
      )
    ).rejects.toThrow('generated no commands')
  })
})
