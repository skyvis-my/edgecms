import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// Runtime import of the SINGLE SOURCE OF TRUTH for the command union. The SDK cannot
// import @edgecms/schemas (it is not publishable), so packages/plugin-sdk/src/index.ts
// duplicates the literal union by design; this test is what makes that duplication safe.
import { commandType } from '../../../schemas/src/commands'

const sdkSourcePath = join(import.meta.dir, '..', 'index.ts')
const loaderSourcePath = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'api', 'src', 'plugins', 'plugin-loader.ts')

/** Literal members actually accepted by the server-side schema at runtime. */
function schemaCommandLiterals(): string[] {
  const raw = (commandType as unknown as { anyOf?: Array<{ const?: unknown }> })?.anyOf
  if (!Array.isArray(raw)) {
    throw new Error(
      'commandType is no longer a flat Type.Union of literals — update this sync test to ' +
        'read its new shape instead of letting the gate go vacuous.',
    )
  }
  return raw.map((member) => {
    if (typeof member?.const !== 'string') {
      throw new Error('commandType contains a non-literal member; the SDK mirror cannot represent it.')
    }
    return member.const
  })
}

/** Literal members written into the published SDK union, parsed from source text. */
function sdkUnionLiterals(): string[] {
  const source = readFileSync(sdkSourcePath, 'utf8')
  const match = /export type PluginCommandType =\s*([^;]*)/.exec(source)
  if (!match?.[1]) {
    throw new Error('Could not find `export type PluginCommandType` in the SDK source.')
  }
  // Stop at the next top-level declaration so doc text cannot leak in.
  const body = match[1].split(/\n(?:export|const|\/\*\*)/)[0] ?? ''
  return [...body.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]).filter((v) => v !== 'PluginCommandType')
}

describe('F-SDK — PluginCommandType mirrors schemas commandType', () => {
  it('accepts every literal the server schema accepts (no false rejects)', () => {
    const sdk = sdkUnionLiterals()
    const schema = schemaCommandLiterals()
    expect(sdk.sort()).toEqual([...schema].sort())
  })

  it('rejects near-miss and legacy spellings the engine never supported', () => {
    // commandType validates bare strings; a valid member returns the string, an
    // invalid one returns the { issues } failure object.
    const accepts = (value: string) => typeof (commandType as unknown as (d: unknown) => unknown)(value) === 'string'
    expect(accepts('createEntry')).toBe(true)
    expect(accepts('createPost')).toBe(false)
    expect(accepts('CreateEntry')).toBe(false)
    expect(accepts('')).toBe(false)
  })

  it('ships the same per-tool command cap the loader enforces', () => {
    // plugin-loader.ts owns PLUGIN_TOOL_COMMAND_CAP; the SDK re-declares the value so
    // authors can size their tools against it. Pin both sides or fail loudly.
    const loaderSource = readFileSync(loaderSourcePath, 'utf8')
    const loaderCap = /const PLUGIN_TOOL_COMMAND_CAP = (\d+)/.exec(loaderSource)?.[1]
    if (!loaderCap) {
      throw new Error('PLUGIN_TOOL_COMMAND_CAP no longer exists in apps/api/src/plugins/plugin-loader.ts — update the SDK mirror.')
    }
    const sdkSource = readFileSync(sdkSourcePath, 'utf8')
    const sdkCap = /export const PLUGIN_TOOL_COMMAND_CAP = (\d+)/.exec(sdkSource)?.[1]
    expect(sdkCap).toBe(loaderCap)
  })
})
