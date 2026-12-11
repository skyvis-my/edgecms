import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  evaluateBundleBudget,
  parseBundleBudgetOptions,
  parsePreloadAssets,
  runBundleBudgetCheck,
} from './check-bundle-budget'

describe('bundle budget gate', () => {
  it('extracts preloaded JS assets from index.html, deduped', () => {
    const html = [
      '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
      '<link rel="modulepreload" href="/assets/react-vendor-def.js">',
      '<link rel="modulepreload" href="/assets/react-vendor-def.js">',
      '<link rel="stylesheet" href="/assets/index-xyz.css">',
      '<script src="/assets/index-abc.js"></script>',
    ].join('\n')
    expect(parsePreloadAssets(html)).toEqual(['index-abc.js', 'react-vendor-def.js'])
  })

  it('passes when total and chunk sizes are within budget', () => {
    const result = evaluateBundleBudget(
      [
        { asset: 'a.js', gzBytes: 100 * 1024 },
        { asset: 'b.js', gzBytes: 50 * 1024 },
      ],
      { budgetKb: 320, maxChunkKb: 120 }
    )
    expect(result.ok).toBe(true)
    expect(result.totalGzKb).toBe(150)
    expect(result.violations).toEqual([])
  })

  it('fails when the total exceeds budget', () => {
    const result = evaluateBundleBudget(
      [{ asset: 'a.js', gzBytes: 400 * 1024 }],
      { budgetKb: 320, maxChunkKb: 500 }
    )
    expect(result.ok).toBe(false)
    expect(result.violations[0]).toContain('exceeds budget 320KB')
  })

  it('fails when a single preloaded chunk exceeds the chunk cap', () => {
    const result = evaluateBundleBudget(
      [{ asset: 'editor-vendor.js', gzBytes: 200 * 1024 }],
      { budgetKb: 500, maxChunkKb: 120 }
    )
    expect(result.ok).toBe(false)
    expect(result.violations[0]).toContain('editor-vendor.js')
  })

  it('parses CLI/env overrides with sane defaults', () => {
    const fromCli = parseBundleBudgetOptions(
      ['--budget-kb', '200', '--max-chunk-kb', '80'],
      {},
      '/tmp/dist'
    )
    expect(fromCli).toEqual({ budgetKb: 200, maxChunkKb: 80, distDir: '/tmp/dist' })

    const fromEnv = parseBundleBudgetOptions(
      [],
      { BUNDLE_BUDGET_GZ_KB: '250' },
      '/tmp/dist'
    )
    expect(fromEnv.budgetKb).toBe(250)
    expect(fromEnv.maxChunkKb).toBe(85)

    // Invalid provided budget values fail closed instead of silently
    // reverting to the default (a typo'd env must not disarm the gate).
    expect(() =>
      parseBundleBudgetOptions(['--budget-kb', 'nope'], {}, '/tmp/dist')
    ).toThrow('Invalid BUNDLE_BUDGET_GZ_KB')
    expect(() =>
      parseBundleBudgetOptions([], { BUNDLE_MAX_CHUNK_GZ_KB: '-5' }, '/tmp/dist')
    ).toThrow('Invalid BUNDLE_MAX_CHUNK_GZ_KB')
    expect(parseBundleBudgetOptions([], {}, '/tmp/dist').budgetKb).toBe(290)
  })

  it('fails vacuously when no assets were parsed', () => {
    const result = evaluateBundleBudget([], { budgetKb: 320, maxChunkKb: 120 })
    expect(result.ok).toBe(false)
    expect(result.violations[0]).toContain('no preloaded JS assets')
  })

  it('rounds the total once from raw bytes, not per file', () => {
    // Two 0.4KB chunks: per-file rounding sums to 0KB; byte sum rounds to 1KB.
    const result = evaluateBundleBudget(
      [
        { asset: 'a.js', gzBytes: 410 },
        { asset: 'b.js', gzBytes: 410 },
      ],
      { budgetKb: 320, maxChunkKb: 120 }
    )
    expect(result.totalGzKb).toBe(1)
    expect(result.ok).toBe(true)
  })

  it('fails when a preloaded asset file is missing from dist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-budget-'))
    const assetsDir = join(dir, 'assets')
    mkdirSync(assetsDir)
    writeFileSync(join(dir, 'index.html'), '<script src="/assets/ghost.js"></script>')
    writeFileSync(join(assetsDir, 'present.js'), 'console.log(1)')
    const missing = runBundleBudgetCheck({ budgetKb: 320, maxChunkKb: 120, distDir: dir })
    expect(missing.ok).toBe(false)
    expect(missing.violations.join('\n')).toContain('ghost.js')
    expect(missing.violations.join('\n')).toContain('missing from dist/assets')
    rmSync(dir, { recursive: true, force: true })
  })
})
