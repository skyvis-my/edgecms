/**
 * Bundle-size gate regression (round-1 runtime gates fix #4).
 * Hypotheses:
 * - H1: an oversized raw bundle (>5 MiB) must FAIL the build, not just log.
 * - H2: growth at/above 3 MiB warns but still builds.
 * - H3: importing this module for the gate helpers must not trigger a build
 *   (import.meta.main guard) — this test file itself proves it.
 */
import { describe, expect, it } from 'bun:test'
import {
  BUNDLE_MAX_BYTES,
  BUNDLE_WARN_BYTES,
  evaluateBundleSize,
  formatBundleSize,
  workerRuntimeOptions,
} from './build-worker'

describe('evaluateBundleSize', () => {
  it('passes a normal-sized bundle', () => {
    expect(evaluateBundleSize(3_075_131)).toBe('ok') // current dist/worker.js
    expect(evaluateBundleSize(BUNDLE_WARN_BYTES - 1)).toBe('ok')
  })

  it('warns at exactly 3 MiB and up to the ceiling', () => {
    expect(evaluateBundleSize(BUNDLE_WARN_BYTES)).toBe('warn')
    expect(evaluateBundleSize(BUNDLE_MAX_BYTES)).toBe('warn')
  })

  it('fails above the 5 MiB raw ceiling (fake oversized bundle)', () => {
    expect(evaluateBundleSize(BUNDLE_MAX_BYTES + 1)).toBe('fail')
    expect(evaluateBundleSize(10 * 1024 * 1024)).toBe('fail')
  })

  it('fails on invalid sizes rather than silently passing', () => {
    expect(evaluateBundleSize(Number.NaN)).toBe('fail')
    expect(evaluateBundleSize(-1)).toBe('fail')
    expect(evaluateBundleSize(Number.POSITIVE_INFINITY)).toBe('fail')
  })

  it('uses a 3 MiB warn threshold and 5 MiB ceiling', () => {
    expect(BUNDLE_WARN_BYTES).toBe(3 * 1024 * 1024)
    expect(BUNDLE_MAX_BYTES).toBe(5 * 1024 * 1024)
  })
})

describe('formatBundleSize', () => {
  it('always reports bytes and MiB', () => {
    expect(formatBundleSize(3_075_131)).toBe('3075131 bytes (2.93 MiB)')
  })
})
it('keeps native scrypt in the Better Auth bundle for nodejs_compat Workers', async () => {
  const compiled = await Bun.build({
    entrypoints: [Bun.resolveSync('better-auth/crypto', import.meta.dir)],
    target: 'browser',
    format: 'esm',
    minify: true,
    ...workerRuntimeOptions,
  })
  const code = await compiled.outputs[0]!.text()
  expect(/import\s*\{[^}]*\bscrypt\b[^}]*\}\s*from\s*["']node:crypto["']/.test(code)).toBe(true)
})
