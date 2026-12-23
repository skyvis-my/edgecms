import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

type MetricName = 'lines' | 'functions' | 'branches'

export interface CoverageSummary {
  lines: CoverageMetric
  functions: CoverageMetric
  branches: CoverageMetric
}

interface CoverageMetric {
  covered: number
  found: number
  percent: number
}

interface CoverageTarget {
  label: string
  path: string
}

interface CoverageOptions {
  targets: CoverageTarget[]
  minimums: Record<MetricName, number>
  requiredSourceDirs: CoverageSourceDir[]
}

interface CoverageSourceDir {
  label: string
  dir: string
}

const DEFAULT_MINIMUMS: Record<MetricName, number> = {
  lines: 100,
  functions: 100,
  branches: 100,
}

function percent(covered: number, found: number) {
  if (found === 0) return 100
  return Number(((covered / found) * 100).toFixed(2))
}

const LCOV_COUNTERS = new Map<string, [MetricName, 'covered' | 'found']>([
  ['LF', ['lines', 'found']],
  ['LH', ['lines', 'covered']],
  ['FNF', ['functions', 'found']],
  ['FNH', ['functions', 'covered']],
  ['BRF', ['branches', 'found']],
  ['BRH', ['branches', 'covered']],
])

function emptySummary(): CoverageSummary {
  return {
    lines: { covered: 0, found: 0, percent: 100 },
    functions: { covered: 0, found: 0, percent: 100 },
    branches: { covered: 0, found: 0, percent: 100 },
  }
}

function accumulateCounter(summary: CoverageSummary, rawLine: string) {
  const [key, value] = rawLine.trim().split(':', 2)
  if (!key || value === undefined) return

  const counter = LCOV_COUNTERS.get(key)
  if (!counter) return

  const count = Number.parseInt(value, 10)
  if (!Number.isFinite(count)) return

  const [metric, field] = counter
  summary[metric][field] += count
}

export function parseLcov(content: string): CoverageSummary {
  const summary = emptySummary()

  for (const rawLine of content.split(/\r?\n/)) {
    accumulateCounter(summary, rawLine)
  }

  for (const metric of Object.values(summary)) {
    metric.percent = percent(metric.covered, metric.found)
  }

  return summary
}

// Ticket 47 (W5-10 P2): bun coverage only emits SF records for files the
// tests import, so unimported production modules never entered the
// denominator and the gate passed while they contributed nothing.
// --require-files-from extends the denominator: every production source
// file under the given dir that is absent from lcov counts as fully
// uncovered. Lines use the non-empty-line count (an upper bound on
// executable lines; type-only files are penalized slightly, which is
// the safe direction). Functions use a definition heuristic that
// overcounts ~14% against real FNF totals on present files — again
// conservative. Floors are reset from measured adjusted actuals.
const FUNCTION_DEFINITION = /\bfunction\s*[A-Za-z_$][\w$]*\s*\(|=>/g

/**
 * High-risk files must have at least one executed line in coverage, not
 * just a diluted denominator contribution. A security-critical module
 * that no test imports would otherwise only move the percentage mean.
 * R10 P2-49 (MAIN parity): ported from MAIN coverage-gate.
 */
export const HIGH_RISK_COVERAGE_FILES: Record<string, readonly string[]> = {
  api: [
    'src/auth/auth.ts',
    'src/auth/api-security.plugin.ts',
    'src/tenants/tenant.middleware.ts',
    'src/tenants/tenant-context.ts',
    'src/entries/publishing-effects.ts',
    'src/webhooks/queue-consumer.ts',
    'src/webhooks/outbox.repository.ts',
    'src/ai/preview-receipt.service.ts',
    'src/public/public.controller.ts',
    'src/commands/engine.ts',
  ],
}

export function parseLcovExecutedFiles(content: string): Set<string> {
  const executed = new Set<string>()
  let current = ''
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('SF:')) {
      current = line.slice(3).trim().replace(/^\.\//, '')
    } else if (line.startsWith('DA:') && current) {
      const hits = Number(line.slice(3).split(',')[1] ?? '')
      if (Number.isFinite(hits) && hits > 0) executed.add(current)
    }
  }
  return executed
}

export function highRiskCoverageFailures(
  label: string,
  lcovFiles: ReadonlySet<string>,
  executedFiles: ReadonlySet<string>
): string[] {
  const failures: string[] = []
  for (const suffix of HIGH_RISK_COVERAGE_FILES[label] ?? []) {
    const matching = [...lcovFiles].find((sf) => sf === suffix || sf.endsWith('/' + suffix))
    if (!matching || !executedFiles.has(matching)) {
      failures.push(`${label} high-risk file ${suffix} has no executed lines in coverage`)
    }
  }
  return failures
}

export function parseLcovFiles(content: string): Set<string> {
  const files = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('SF:')) {
      const path = line.slice(3).trim().replace(/^\.\//, '')
      if (path) files.add(path)
    }
  }
  return files
}

export function isProductionSourceFile(name: string): boolean {
  if (!name.endsWith('.ts') && !name.endsWith('.tsx')) return false
  if (name.endsWith('.d.ts') || name.endsWith('.gen.ts')) return false
  if (
    name.includes('.test.') ||
    name.includes('.spec.') ||
    name.includes('.bench.')
  ) {
    return false
  }
  return true
}

function collectProductionFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && isProductionSourceFile(entry.name)) found.push(path)
    }
  }
  walk(dir)
  return found
}

export function findMissingSourceFiles(dir: string, lcovFiles: Set<string>): string[] {
  const missing: string[] = []
  for (const file of collectProductionFiles(dir)) {
    const rel = relative(dir, file).split('\\').join('/')
    let present = false
    for (const sf of lcovFiles) {
      if (sf === rel || sf.endsWith('/' + rel)) {
        present = true
        break
      }
    }
    if (!present) missing.push(file)
  }
  return missing
}

export function applySourceDenominator(summary: CoverageSummary, missingFiles: string[]) {
  let addedLines = 0
  let addedFunctions = 0
  for (const file of missingFiles) {
    const text = readFileSync(file, 'utf8')
    addedLines += text.split(/\r?\n/).filter((line) => line.trim().length > 0).length
    addedFunctions += text.match(FUNCTION_DEFINITION)?.length ?? 0
  }
  summary.lines.found += addedLines
  summary.functions.found += addedFunctions
  summary.lines.percent = percent(summary.lines.covered, summary.lines.found)
  summary.functions.percent = percent(summary.functions.covered, summary.functions.found)
  return { addedLines, addedFunctions }
}

function parseTarget(value: string): CoverageTarget {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error(`Invalid --target value: ${value}. Use label:path/to/lcov.info`)
  }

  return {
    label: value.slice(0, separator),
    path: value.slice(separator + 1),
  }
}

function parseSourceDir(value: string): CoverageSourceDir {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error(`Invalid --require-files-from value: ${value}. Use label:path/to/src`)
  }
  return { label: value.slice(0, separator), dir: value.slice(separator + 1) }
}

interface FlagHandler {
  flag: string
  apply: (options: CoverageOptions, value: string) => void
}

const FLAG_HANDLERS: FlagHandler[] = [
  { flag: '--target', apply: (options, value) => { options.targets.push(parseTarget(value)) } },
  { flag: '--min-lines', apply: (options, value) => { options.minimums.lines = Number(value) } },
  {
    flag: '--min-functions',
    apply: (options, value) => { options.minimums.functions = Number(value) },
  },
  {
    flag: '--min-branches',
    apply: (options, value) => { options.minimums.branches = Number(value) },
  },
  { flag: '--require-files-from', apply: (options, value) => { options.requiredSourceDirs.push(parseSourceDir(value)) } },
]

// Returns how many argv entries the option at `index` consumed, or 0 when unrecognized.
function applyOption(args: string[], index: number, options: CoverageOptions) {
  const arg = args[index]

  for (const { flag, apply } of FLAG_HANDLERS) {
    if (arg === flag) {
      const value = args[index + 1]
      if (!value) throw new Error(`${flag} requires a value`)
      apply(options, value)
      return 2
    }
    if (arg.startsWith(`${flag}=`)) {
      apply(options, arg.slice(flag.length + 1))
      return 1
    }
  }

  return 0
}

function assertOptions(options: CoverageOptions) {
  if (options.targets.length === 0) {
    throw new Error('Coverage gate requires at least one --target label:path/to/lcov.info')
  }

  const targetLabels = new Set(options.targets.map((target) => target.label))
  for (const sourceDir of options.requiredSourceDirs) {
    if (!targetLabels.has(sourceDir.label)) {
      throw new Error(`--require-files-from label "${sourceDir.label}" has no matching --target`)
    }
  }

  for (const [metric, minimum] of Object.entries(options.minimums)) {
    if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) {
      throw new Error(`Invalid ${metric} minimum: ${minimum}`)
    }
  }
}

export function parseCoverageOptions(args: string[]): CoverageOptions {
  const options: CoverageOptions = {
    targets: [],
    minimums: { ...DEFAULT_MINIMUMS },
    requiredSourceDirs: [],
  }

  let index = 0
  while (index < args.length) {
    const consumed = applyOption(args, index, options)
    if (consumed === 0) {
      throw new Error(`Unsupported coverage gate option: ${args[index]}`)
    }
    index += consumed
  }

  assertOptions(options)

  return options
}

export function formatCoverageSummary(label: string, summary: CoverageSummary) {
  return [
    `${label}:`,
    `  lines ${summary.lines.percent}% (${summary.lines.covered}/${summary.lines.found})`,
    `  functions ${summary.functions.percent}% (${summary.functions.covered}/${summary.functions.found})`,
    `  branches ${summary.branches.percent}% (${summary.branches.covered}/${summary.branches.found})`,
  ].join('\n')
}

function assertMinimums(label: string, summary: CoverageSummary, minimums: Record<MetricName, number>) {
  const failures = (Object.entries(minimums) as Array<[MetricName, number]>)
    .flatMap(([metric, minimum]) => {
      if (minimum > 0 && summary[metric].found === 0) {
        return [`${label} ${metric} has no coverage counters`]
      }
      if (summary[metric].percent < minimum) {
        return [`${label} ${metric} ${summary[metric].percent}% < ${minimum}%`]
      }
      return []
    })

  return failures
}


export function warnMissingCounters(label: string, summary: CoverageSummary, minimums: Record<MetricName, number>) {
  const warnings: string[] = []
  for (const metric of ['lines', 'functions', 'branches'] as MetricName[]) {
    if (summary[metric].found === 0) {
      warnings.push(
        `${label}: lcov has NO ${metric} counters (found=0). ` +
          (minimums[metric] > 0
            ? `The gate fails this target ("no coverage counters" check).`
            : `The --min-${metric} floor is 0, so NOTHING is enforced for ${metric} — ` +
              `this usually means the runtime cannot emit ${metric} data (e.g. Bun 1.4.x test coverage emits no branches).`)
      )
    }
  }
  for (const warning of warnings) console.warn(`[WARN] ${warning}`)
  return warnings
}

export function runCoverageGate(args: string[]) {
  const options = parseCoverageOptions(args)
  const failures: string[] = []

  for (const target of options.targets) {
    const lcov = readFileSync(target.path, 'utf8')
    const summary = parseLcov(lcov)
    for (const sourceDir of options.requiredSourceDirs) {
      if (sourceDir.label !== target.label) continue
      const missing = findMissingSourceFiles(sourceDir.dir, parseLcovFiles(lcov))
      if (missing.length > 0) {
        const { addedLines, addedFunctions } = applySourceDenominator(summary, missing)
        console.log(
          `${target.label}: source denominator +${addedLines} lines/+${addedFunctions} functions from ${missing.length} production file(s) missing from lcov:`
        )
        for (const file of missing) console.log(`  missing: ${file}`)
      }
    }
    console.log(formatCoverageSummary(target.label, summary))
    warnMissingCounters(target.label, summary, options.minimums)
    failures.push(...assertMinimums(target.label, summary, options.minimums))
    failures.push(
      ...highRiskCoverageFailures(target.label, parseLcovFiles(lcov), parseLcovExecutedFiles(lcov))
    )
  }

  if (failures.length > 0) {
    console.error(failures.map((failure) => `[FAIL] ${failure}`).join('\n'))
    return 1
  }

  console.log('[PASS] coverage gate')
  return 0
}

if (import.meta.main) {
  process.exitCode = runCoverageGate(Bun.argv.slice(2))
}
