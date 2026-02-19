import { describe, expect, it } from 'bun:test'
import { commandEnvelopeSchema, commandResultSchema } from '../commands'

describe('@edgecms/schemas commands', () => {
  it('exports ArkType command schemas', () => {
    expect(commandEnvelopeSchema).toBeDefined()
    expect(commandResultSchema).toBeDefined()
  })
})
