import { describe, expect, it } from 'bun:test'
import { envSchema } from '../../env'

describe('env schema', () => {
  it('requires Entra ID + AI gateway env keys in schema', () => {
    expect(envSchema).toHaveProperty('ENTRA_CLIENT_ID')
    expect(envSchema).toHaveProperty('ENTRA_CLIENT_SECRET')
    expect(envSchema).toHaveProperty('AI_GATEWAY_URL')
  })

  it('exposes plugin manifest config key in schema', () => {
    expect(envSchema).toHaveProperty('EDGE_PLUGINS_JSON')
    expect(envSchema).toHaveProperty('EDGE_PLUGIN_HOOK_TIMEOUT_MS')
  })
})
