import { readFileSync } from 'node:fs'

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
    const summary = parseLcov(readFileSync(target.path, 'utf8'))
    console.log(formatCoverageSummary(target.label, summary))
    warnMissingCounters(target.label, summary, options.minimums)
    failures.push(...assertMinimums(target.label, summary, options.minimums))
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
