import { PUBLIC_READ_PERFORMANCE_GOALS } from '../apps/api/src/observability/performance-goals'

export type PublicReadPerformanceMode = 'local' | 'remote'

export type PublicReadPerformanceOptions = {
  mode: PublicReadPerformanceMode
  baseURL: string
  path: string
  samples: number
  warmup: number
}

export type PublicReadTimingSummary = {
  count: number
  minMs: number
  maxMs: number
  p50Ms: number
  p95Ms: number
}

export type PublicReadPerformanceResult = {
  proof: 'local' | 'deployed'
  goal: string
  url: string
  thresholdMs: number
  summary: PublicReadTimingSummary
  passed: boolean
}

export type RemotePublicReadReceiptTemplate = {
  url: string
  command: string
  measuredAt: string
  p95Ms: number
  proof: 'deployed'
}

const localDefaultBaseURL = 'http://127.0.0.1:8787'

function getArg(args: string[], name: string) {
  const inline = args.find((arg) => arg.startsWith(`${name}=`))
  if (inline) return inline.slice(name.length + 1)

  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function parsePositiveInteger(value: string | undefined, fallback: number, label: string) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`)
  }
  return parsed
}

function parseNonNegativeInteger(value: string | undefined, fallback: number, label: string) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative integer`)
  }
  return parsed
}

export function parsePublicReadPerformanceOptions(
  args: string[],
  env: Record<string, string | undefined> = process.env
): PublicReadPerformanceOptions {
  const mode = (getArg(args, '--mode') ?? 'local') as PublicReadPerformanceMode
  if (!['local', 'remote'].includes(mode)) {
    throw new Error(`Unsupported public read performance mode: ${mode}`)
  }

  const baseURL =
    getArg(args, '--base-url') ??
    env.EDGE_CMS_URL ??
    env.BASE_URL ??
    (mode === 'local' ? localDefaultBaseURL : undefined)
  const path = getArg(args, '--path') ?? env.EDGE_CMS_PUBLIC_READ_PATH

  if (!baseURL) {
    throw new Error('Remote public read performance proof requires --base-url, EDGE_CMS_URL, or BASE_URL')
  }
  if (!path) {
    throw new Error('Public read performance proof requires --path or EDGE_CMS_PUBLIC_READ_PATH')
  }

  return {
    mode,
    baseURL,
    path,
    samples: parsePositiveInteger(getArg(args, '--samples'), 20, '--samples'),
    warmup: parseNonNegativeInteger(getArg(args, '--warmup'), 3, '--warmup'),
  }
}

export function buildBenchmarkURL(baseURL: string, path: string) {
  return new URL(path, baseURL.endsWith('/') ? baseURL : `${baseURL}/`).toString()
}

export function percentile(durationsMs: number[], rank: number) {
  if (durationsMs.length === 0) return 0
  const sorted = [...durationsMs].sort((a, b) => a - b)
  const index = Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1)
  return sorted[index] ?? 0
}

function roundMs(value: number) {
  return Number(value.toFixed(2))
}

export function summarizeDurations(durationsMs: number[]): PublicReadTimingSummary {
  if (durationsMs.length === 0) {
    return { count: 0, minMs: 0, maxMs: 0, p50Ms: 0, p95Ms: 0 }
  }

  return {
    count: durationsMs.length,
    minMs: roundMs(Math.min(...durationsMs)),
    maxMs: roundMs(Math.max(...durationsMs)),
    p50Ms: roundMs(percentile(durationsMs, 50)),
    p95Ms: roundMs(percentile(durationsMs, 95)),
  }
}

export function evaluatePublicReadTimings(options: {
  mode: PublicReadPerformanceMode
  baseURL: string
  path: string
  durationsMs: number[]
}): PublicReadPerformanceResult {
  const proof = options.mode === 'local' ? 'local' : 'deployed'
  const thresholdMs =
    options.mode === 'local'
      ? PUBLIC_READ_PERFORMANCE_GOALS.localP95Ms
      : PUBLIC_READ_PERFORMANCE_GOALS.deployedP95Ms
  const summary = summarizeDurations(options.durationsMs)

  return {
    proof,
    goal: `${options.mode === 'local' ? 'Local' : 'Deployed'} public read p95`,
    url: buildBenchmarkURL(options.baseURL, options.path),
    thresholdMs,
    summary,
    passed: summary.p95Ms <= thresholdMs,
  }
}

export function buildRemotePublicReadReceiptTemplate(
  result: PublicReadPerformanceResult,
  command: string,
  measuredAt: string
): RemotePublicReadReceiptTemplate {
  if (result.proof !== 'deployed') {
    throw new Error('Remote public-read receipt requires deployed proof')
  }
  return {
    url: result.url,
    command,
    measuredAt,
    p95Ms: result.summary.p95Ms,
    proof: 'deployed',
  }
}

async function timeRequest(url: string) {
  const startedAt = performance.now()
  const response = await fetch(url)
  await response.arrayBuffer()
  const durationMs = performance.now() - startedAt

  if (!response.ok) {
    throw new Error(`Public read failed with HTTP ${response.status}`)
  }

  return durationMs
}

async function runPublicReadPerformance(options: PublicReadPerformanceOptions) {
  const url = buildBenchmarkURL(options.baseURL, options.path)

  for (let index = 0; index < options.warmup; index += 1) {
    await timeRequest(url)
  }

  const durationsMs: number[] = []
  for (let index = 0; index < options.samples; index += 1) {
    durationsMs.push(await timeRequest(url))
  }

  return evaluatePublicReadTimings({ ...options, durationsMs })
}

export async function main(args = Bun.argv.slice(2)) {
  const result = await runPublicReadPerformance(parsePublicReadPerformanceOptions(args))
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exit(1)
}

if (import.meta.main) {
  await main()
}
