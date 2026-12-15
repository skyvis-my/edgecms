import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  applySourceDenominator,
  findMissingSourceFiles,
  formatCoverageSummary,
  isProductionSourceFile,
  parseCoverageOptions,
  parseLcov,
  parseLcovExecutedFiles,
  parseLcovFiles,
  highRiskCoverageFailures,
  runCoverageGate,
} from './coverage-gate'

const SAMPLE_LCOV = [
  'TN:',
  'SF:src/example.ts',
  'FN:1,covered',
  'FN:2,uncovered',
  'FNF:2',
  'FNH:1',
  'DA:1,1',
  'DA:2,0',
  'LF:2',
  'LH:1',
  'BRDA:1,0,0,1',
  'BRDA:2,0,0,0',
  'BRF:2',
  'BRH:1',
  'end_of_record',
].join('\n')

describe('coverage-gate lcov parser', () => {
  it('summarizes lines, functions, and branches from lcov counters', () => {
    expect(parseLcov(SAMPLE_LCOV)).toEqual({
      lines: { covered: 1, found: 2, percent: 50 },
      functions: { covered: 1, found: 2, percent: 50 },
      branches: { covered: 1, found: 2, percent: 50 },
    })
  })

  it('treats empty branch totals as fully covered', () => {
    const summary = parseLcov(['SF:src/example.ts', 'LF:1', 'LH:1', 'FNF:1', 'FNH:1'].join('\n'))

    expect(summary.branches).toEqual({ covered: 0, found: 0, percent: 100 })
  })

  it('formats compact human-readable summaries', () => {
    expect(formatCoverageSummary('api', parseLcov(SAMPLE_LCOV))).toContain('lines 50% (1/2)')
  })
})

describe('coverage-gate option parser', () => {
  it('parses targets and explicit thresholds', () => {
    expect(
      parseCoverageOptions([
        '--target',
        'api:coverage/api/lcov.info',
        '--min-lines=90',
        '--min-functions',
        '91',
        '--min-branches=92',
      ])
    ).toEqual({
      targets: [{ label: 'api', path: 'coverage/api/lcov.info' }],
      minimums: { lines: 90, functions: 91, branches: 92 },
      requiredSourceDirs: [],
    })
  })

  it('defaults to strict 100% minimums', () => {
    expect(parseCoverageOptions(['--target=admin:coverage/admin/lcov.info']).minimums).toEqual({
      lines: 100,
      functions: 100,
      branches: 100,
    })
  })

  it('rejects invalid thresholds', () => {
    expect(() =>
      parseCoverageOptions(['--target=api:coverage/api/lcov.info', '--min-lines=101'])
    ).toThrow('Invalid lines minimum: 101')
  })

  it('fails strict gates when a required metric has no counters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-gate-'))
    const lcovPath = join(dir, 'lcov.info')

    try {
      writeFileSync(lcovPath, ['SF:src/example.ts', 'LF:1', 'LH:1', 'FNF:1', 'FNH:1'].join('\n'))

      expect(
        runCoverageGate([
          '--target',
          `api:${lcovPath}`,
          '--min-lines=100',
          '--min-functions=100',
          '--min-branches=100',
        ])
      ).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('coverage-gate source denominator (ticket 47)', () => {
  it('classifies production source files, excluding tests and type-only files', () => {
    expect(isProductionSourceFile('page.tsx')).toBe(true)
    expect(isProductionSourceFile('service.ts')).toBe(true)
    expect(isProductionSourceFile('service.test.ts')).toBe(false)
    expect(isProductionSourceFile('page.spec.tsx')).toBe(false)
    expect(isProductionSourceFile('api-hot-paths.bench.test.ts')).toBe(false)
    expect(isProductionSourceFile('types.d.ts')).toBe(false)
    expect(isProductionSourceFile('routeTree.gen.ts')).toBe(false)
    expect(isProductionSourceFile('styles.css')).toBe(false)
  })

  it('finds production files missing from the lcov SF set by suffix match', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-src-'))
    try {
      mkdirSync(join(dir, 'features'), { recursive: true })
      writeFileSync(join(dir, 'features', 'present.ts'), 'export const a = 1\n')
      writeFileSync(join(dir, 'features', 'missing.ts'), 'export const b = 2\n')
      writeFileSync(join(dir, 'features', 'missing.test.ts'), 'export const c = 3\n')

      const lcovFiles = parseLcovFiles('SF:src/features/present.ts\nend_of_record\n')
      expect(findMissingSourceFiles(dir, lcovFiles)).toEqual([
        join(dir, 'features', 'missing.ts'),
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts missing files as uncovered lines and functions in the denominator', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-denom-'))
    try {
      const missingPath = join(dir, 'missing.ts')
      writeFileSync(
        missingPath,
        'export function alpha() { return 1 }\n\nexport const beta = () => 2\n'
      )

      const summary = parseLcov(SAMPLE_LCOV)
      const { addedLines, addedFunctions } = applySourceDenominator(summary, [missingPath])

      expect(addedLines).toBe(2)
      expect(addedFunctions).toBe(2)
      expect(summary.lines).toEqual({ covered: 1, found: 4, percent: 25 })
      expect(summary.functions).toEqual({ covered: 1, found: 4, percent: 25 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails the gate when a required source file is missing from lcov below the floor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-gate-src-'))
    try {
      const srcDir = join(dir, 'src')
      mkdirSync(srcDir, { recursive: true })
      writeFileSync(join(srcDir, 'never-imported.ts'), 'export function never() { return 0 }\n')
      const lcovPath = join(dir, 'lcov.info')
      writeFileSync(lcovPath, ['SF:src/example.ts', 'LF:2', 'LH:2', 'FNF:1', 'FNH:1', 'BRF:1', 'BRH:1'].join('\n'))

      expect(
        runCoverageGate([
          '--target',
          `api:${lcovPath}`,
          '--require-files-from',
          `api:${srcDir}`,
          '--min-lines=100',
          '--min-functions=100',
          '--min-branches=0',
        ])
      ).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects --require-files-from without a matching target label', () => {
    expect(() =>
      parseCoverageOptions([
        '--target=api:coverage/api/lcov.info',
        '--require-files-from=admin:apps/admin/src',
      ])
    ).toThrow('has no matching --target')
  })
})

describe('high-risk coverage presence', () => {
  const lcovWith = (da: string) =>
    ['SF:apps/api/src/auth/auth.ts', da, 'end_of_record'].join('\n')

  it('executed files require a DA hit above zero', () => {
    expect(parseLcovExecutedFiles(lcovWith('DA:1,3')).has('apps/api/src/auth/auth.ts')).toBe(true)
    expect(parseLcovExecutedFiles(lcovWith('DA:1,0')).has('apps/api/src/auth/auth.ts')).toBe(false)
  })

  it('flags listed files with no executed lines and passes executed ones', () => {
    const files = parseLcovFiles(lcovWith('DA:1,0'))
    const failures = highRiskCoverageFailures('api', files, parseLcovExecutedFiles(lcovWith('DA:1,0')))
    expect(failures.some((f) => f.includes('src/auth/auth.ts'))).toBe(true)

    const executedLcov = lcovWith('DA:1,2')
    const authFailure = highRiskCoverageFailures(
      'api',
      parseLcovFiles(executedLcov),
      parseLcovExecutedFiles(executedLcov)
    ).find((f) => f.includes('src/auth/auth.ts'))
    expect(authFailure).toBeUndefined()
  })

  it('ignores labels without a high-risk list', () => {
    expect(highRiskCoverageFailures('admin', new Set(), new Set())).toEqual([])
  })
})
