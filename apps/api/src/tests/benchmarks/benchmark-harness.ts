export type BenchmarkRequestFactory = (iteration: number) => Request

export type BenchmarkCase = {
  name: string
  request: BenchmarkRequestFactory
  expectedStatus: number
  budgetMs?: number
  warmup?: number
  samples?: number
  assertResponse?: (response: Response, body: string) => void | Promise<void>
}

export type BenchmarkSummary = {
  name: string
  expectedStatus: number
  samples: number
  minMs: number
  medianMs: number
  p95Ms: number
  maxMs: number
  budgetMs: number
  overBudget: boolean
}

type AppLike = {
  handle(request: Request): Response | Promise<Response>
}

async function consumeResponse(response: Response): Promise<string> {
  return response.text()
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)
  return sorted[index] ?? 0
}

function roundMs(value: number): number {
  return Number(value.toFixed(3))
}

async function timedHandle(app: AppLike, request: Request): Promise<{
  status: number
  ms: number
  response: Response
  body: string
}> {
  const start = process.hrtime.bigint()
  const response = await app.handle(request)
  const body = await consumeResponse(response)
  const end = process.hrtime.bigint()
  return {
    status: response.status,
    ms: Number(end - start) / 1_000_000,
    response,
    body,
  }
}

export async function runBenchmarkCase(app: AppLike, testCase: BenchmarkCase): Promise<BenchmarkSummary> {
  const warmup = testCase.warmup ?? 10
  const samples = testCase.samples ?? 40
  const budgetMs = testCase.budgetMs ?? 1

  for (let i = 0; i < warmup; i++) {
    const result = await timedHandle(app, testCase.request(i))
    if (result.status !== testCase.expectedStatus) {
      throw new Error(
        `${testCase.name} warmup returned ${result.status}, expected ${testCase.expectedStatus}`
      )
    }
    await testCase.assertResponse?.(result.response, result.body)
  }

  const durations: number[] = []
  for (let i = 0; i < samples; i++) {
    const result = await timedHandle(app, testCase.request(i + warmup))
    if (result.status !== testCase.expectedStatus) {
      throw new Error(
        `${testCase.name} sample ${i} returned ${result.status}, expected ${testCase.expectedStatus}`
      )
    }
    await testCase.assertResponse?.(result.response, result.body)
    durations.push(result.ms)
  }

  const sorted = [...durations].sort((a, b) => a - b)
  const min = sorted[0] ?? 0
  const max = sorted[sorted.length - 1] ?? 0
  const median = percentile(sorted, 0.5)
  const p95 = percentile(sorted, 0.95)

  return {
    name: testCase.name,
    expectedStatus: testCase.expectedStatus,
    samples,
    minMs: roundMs(min),
    medianMs: roundMs(median),
    p95Ms: roundMs(p95),
    maxMs: roundMs(max),
    budgetMs,
    overBudget: median > budgetMs,
  }
}
