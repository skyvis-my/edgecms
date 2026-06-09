import { describe, expect, it } from 'bun:test'
import { commandEnvelopeSchema, commandResultSchema, updateEntryPayload } from '../commands'

describe('@edgecms/schemas commands', () => {
  it('exports ArkType command schemas', () => {
    expect(commandEnvelopeSchema).toBeDefined()
    expect(commandResultSchema).toBeDefined()
  })

  it('validates AI command envelopes for plugin-generated updates', () => {
    const envelope = commandEnvelopeSchema({
      type: 'updateEntry',
      payload: { entryId: 'entry-1', data: { seoTitle: 'Launch' } },
      actor: { userId: 'ai-agent', source: 'ai' },
      dryRun: true,
      timestamp: '2026-06-08T00:00:00.000Z',
    })

    expect(envelope).toMatchObject({
      type: 'updateEntry',
      actor: { source: 'ai' },
      dryRun: true,
    })
  })

  it('rejects invalid command types', () => {
    expect(
      commandEnvelopeSchema({
        type: 'rewriteEverything',
        payload: {},
        actor: { userId: 'ai-agent', source: 'ai' },
        timestamp: '2026-06-08T00:00:00.000Z',
      })
    ).toHaveProperty('issues')
  })

  it('rejects update entry payloads without an entry id', () => {
    expect(updateEntryPayload({ data: { title: 'Missing id' } })).toHaveProperty('issues')
  })

  it('keeps dry-run command results auditable with reviewer-visible diff', () => {
    const result = commandResultSchema({
      commandId: 'cmd-1',
      type: 'updateEntry',
      status: 'dry_run',
      diff: [{ path: 'data.seoTitle', before: 'Draft', after: 'Launch' }],
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    expect(result).toMatchObject({
      commandId: 'cmd-1',
      status: 'dry_run',
      diff: [{ path: 'data.seoTitle' }],
    })
  })
})
