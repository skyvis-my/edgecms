import { PUBLIC_READ_PERFORMANCE_GOALS } from '../apps/api/src/observability/performance-goals'
import { getArg } from './cli-args'

export type PublicReadPerformanceMode = 'local' | 'remote'
export type PublicReadProofType = 'local' | 'deployed' | 'remote'
export type PublicReadWorkloadKind = 'detail' | 'list' | 'singleton'

export type PublicReadWorkloadExpectation = {
  kind: PublicReadWorkloadKind
  expectedId?: string
  expectedSlug?: string
  expectedCollection?: string
  tenantMarker?: string
  allowEmpty?: boolean
}

export type PublicReadPerformanceOptions = {
  mode: PublicReadPerformanceMode
  baseURL: string
  path: string
  samples: number
  warmup: number
  timeoutMs?: number
  deploymentIdentity?: string
  expectation?: PublicReadWorkloadExpectation
}

export type PublicReadTimingSummary = {
  count: number
  minMs: number
  maxMs: number
  p50Ms: number
  p95Ms: number
}

export type PublicReadCounts = {
  attempted: number
  completed: number
  valid: number
  failed: number
}

export type PublicReadFailure = {
  iteration: number
  phase: 'warmup' | 'sample'
  error: string
  status?: number
  durationMs?: number
  timedOut: boolean
}

export type PublicReadPercentiles = {
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
}

export type PublicReadExtendedMetrics = {
  percentiles: PublicReadPercentiles
  throughputRps: number
  memoryDeltaBytes: number
}

export type PublicReadPerformanceResult = {
  proof: PublicReadProofType
  goal: string
  url: string
  thresholdMs: number
  summary: PublicReadTimingSummary
  validationSummary?: PublicReadTimingSummary
  metrics?: PublicReadExtendedMetrics
  counts: PublicReadCounts
  failures?: PublicReadFailure[]
  deploymentIdentity?: string
  deploymentVerified: boolean
  passed: boolean
}

export type RemotePublicReadReceiptTemplate = {
  url: string
  command: string
  measuredAt: string
  p95Ms: number
  proof: 'deployed'
  deploymentIdentity?: string
}

export type TimedRequestResult = {
  durationMs: number
  validationMs: number
  status: number
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type PublicReadResponseValidator = (response: Response, bodyText: string) => void

export type RunPublicReadPerformanceDependencies = {
  fetchFn?: FetchLike
  validator?: PublicReadResponseValidator
}

const localDefaultBaseURL = 'http://127.0.0.1:8787'
const localDefaultPath = '/api/public/posts'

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

function parsePublicReadMode(args: string[]): PublicReadPerformanceMode {
  const mode = (getArg(args, '--mode') ?? 'local') as PublicReadPerformanceMode
  if (!['local', 'remote'].includes(mode)) {
    throw new Error(`Unsupported public read performance mode: ${mode}`)
  }
  return mode
}

function resolvePublicReadBaseURL(
  args: string[],
  env: Record<string, string | undefined>,
  mode: PublicReadPerformanceMode
) {
  const baseURL =
    getArg(args, '--base-url') ??
    env.EDGE_CMS_URL ??
    env.BASE_URL ??
    (mode === 'local' ? localDefaultBaseURL : undefined)
  if (!baseURL) {
    throw new Error('Remote public read performance proof requires --base-url, EDGE_CMS_URL, or BASE_URL')
  }
  return baseURL
}

function resolvePublicReadPath(
  args: string[],
  env: Record<string, string | undefined>,
  mode: PublicReadPerformanceMode
) {
  const path =
    getArg(args, '--path') ??
    env.EDGE_CMS_PUBLIC_READ_PATH ??
    (mode === 'local' ? localDefaultPath : undefined)
  if (!path) {
    throw new Error('Public read performance proof requires --path or EDGE_CMS_PUBLIC_READ_PATH')
  }
  return path
}

function parseExpectedKind(
  args: string[],
  env: Record<string, string | undefined>
): PublicReadWorkloadKind | undefined {
  const expectedKind = (getArg(args, '--expected-kind') ?? env.EDGE_CMS_EXPECTED_KIND) as
    | PublicReadWorkloadKind
    | undefined
  if (expectedKind && !['detail', 'list', 'singleton'].includes(expectedKind)) {
    throw new Error(`Unsupported expected kind: ${expectedKind}`)
  }
  return expectedKind
}

function resolveAllowEmpty(args: string[], env: Record<string, string | undefined>) {
  const allowEmptyRaw = getArg(args, '--allow-empty') ?? env.EDGE_CMS_ALLOW_EMPTY
  if (allowEmptyRaw !== undefined) return allowEmptyRaw !== 'false'
  return args.includes('--allow-empty') ? true : undefined
}

function parseWorkloadExpectation(
  args: string[],
  env: Record<string, string | undefined>
): PublicReadWorkloadExpectation | undefined {
  const expectedKind = parseExpectedKind(args, env)
  const expectedId = getArg(args, '--expected-id') ?? env.EDGE_CMS_EXPECTED_ID
  const expectedSlug = getArg(args, '--expected-slug') ?? env.EDGE_CMS_EXPECTED_SLUG
  const expectedCollection = getArg(args, '--expected-collection') ?? env.EDGE_CMS_EXPECTED_COLLECTION
  const tenantMarker = getArg(args, '--tenant-marker') ?? env.EDGE_CMS_TENANT_MARKER
  const allowEmpty = resolveAllowEmpty(args, env)

  if (!expectedKind && !expectedId && !expectedSlug && !expectedCollection && !tenantMarker && allowEmpty === undefined) {
    return undefined
  }
  if (!expectedKind) {
    throw new Error('--expected-kind (detail, list, or singleton) is required when configuring workload expectations')
  }

  return {
    kind: expectedKind,
    ...(expectedId ? { expectedId } : {}),
    ...(expectedSlug ? { expectedSlug } : {}),
    ...(expectedCollection ? { expectedCollection } : {}),
    ...(tenantMarker ? { tenantMarker } : {}),
    allowEmpty: allowEmpty ?? false,
  }
}

function parseTimeoutMsOption(args: string[], env: Record<string, string | undefined>) {
  const timeoutMsRaw = getArg(args, '--timeout-ms') ?? env.EDGE_CMS_REQUEST_TIMEOUT_MS
  return timeoutMsRaw !== undefined ? parsePositiveInteger(timeoutMsRaw, 5000, '--timeout-ms') : undefined
}

function resolveDeploymentIdentity(args: string[], env: Record<string, string | undefined>) {
  return (
    getArg(args, '--deployment-id') ??
    getArg(args, '--deployment-identity') ??
    env.EDGE_CMS_DEPLOYMENT_ID ??
    env.EDGE_CMS_DEPLOYMENT_IDENTITY
  )
}

export function parsePublicReadPerformanceOptions(
  args: string[],
  env: Record<string, string | undefined> = process.env
): PublicReadPerformanceOptions {
  const mode = parsePublicReadMode(args)
  const baseURL = resolvePublicReadBaseURL(args, env, mode)
  const path = resolvePublicReadPath(args, env, mode)
  const expectation = parseWorkloadExpectation(args, env)
  const timeoutMs = parseTimeoutMsOption(args, env)
  const deploymentIdentity = resolveDeploymentIdentity(args, env)

  const parsed: PublicReadPerformanceOptions = {
    mode,
    baseURL,
    path,
    samples: parsePositiveInteger(getArg(args, '--samples'), 20, '--samples'),
    warmup: parseNonNegativeInteger(getArg(args, '--warmup'), 3, '--warmup'),
  }
  if (timeoutMs !== undefined) {
    parsed.timeoutMs = timeoutMs
  }
  if (deploymentIdentity) {
    parsed.deploymentIdentity = deploymentIdentity
  }
  if (expectation) {
    parsed.expectation = expectation
  }
  return parsed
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

export function summarizePercentiles(durationsMs: number[]): PublicReadPercentiles {
  if (durationsMs.length === 0) {
    return { p50Ms: 0, p90Ms: 0, p95Ms: 0, p99Ms: 0 }
  }
  return {
    p50Ms: roundMs(percentile(durationsMs, 50)),
    p90Ms: roundMs(percentile(durationsMs, 90)),
    p95Ms: roundMs(percentile(durationsMs, 95)),
    p99Ms: roundMs(percentile(durationsMs, 99)),
  }
}

type EvaluatePublicReadTimingsOptions = {
  mode: PublicReadPerformanceMode
  baseURL: string
  path: string
  durationsMs: number[]
  validationDurationsMs?: number[]
  counts?: PublicReadCounts
  failures?: PublicReadFailure[]
  deploymentIdentity?: string
  throughputRps?: number
  memoryDeltaBytes?: number
}

function assertEvaluatableDurations(durationsMs: number[], counts?: PublicReadCounts) {
  if (durationsMs.some((d) => typeof d !== 'number' || !Number.isFinite(d))) {
    throw new Error('Evaluation rejected: measured durations must be finite numbers')
  }
  if (durationsMs.length === 0 && (!counts || counts.valid > 0)) {
    throw new Error('Evaluation rejected: measured durations cannot be empty')
  }
}

function resolveProof(mode: PublicReadPerformanceMode, deploymentVerified: boolean): PublicReadProofType {
  if (mode === 'local') return 'local'
  return deploymentVerified ? 'deployed' : 'remote'
}

function resolveGoal(mode: PublicReadPerformanceMode, deploymentVerified: boolean) {
  if (mode === 'local') return 'Local public read p95'
  return deploymentVerified ? 'Deployed public read p95' : 'Remote (unverified) public read p95'
}

function resolveThresholdMs(mode: PublicReadPerformanceMode) {
  return mode === 'local'
    ? PUBLIC_READ_PERFORMANCE_GOALS.localP95Ms
    : PUBLIC_READ_PERFORMANCE_GOALS.deployedP95Ms
}

function resolveCounts(counts: PublicReadCounts | undefined, sampleCount: number): PublicReadCounts {
  return counts ?? {
    attempted: sampleCount,
    completed: sampleCount,
    valid: sampleCount,
    failed: 0,
  }
}

function buildExtendedMetrics(options: EvaluatePublicReadTimingsOptions): PublicReadExtendedMetrics {
  return {
    percentiles: summarizePercentiles(options.durationsMs),
    throughputRps: options.throughputRps ?? 0,
    memoryDeltaBytes: options.memoryDeltaBytes ?? 0,
  }
}

export function evaluatePublicReadTimings(options: EvaluatePublicReadTimingsOptions): PublicReadPerformanceResult {
  assertEvaluatableDurations(options.durationsMs, options.counts)

  const deploymentVerified = options.mode === 'remote' && Boolean(options.deploymentIdentity)
  const thresholdMs = resolveThresholdMs(options.mode)
  const summary = summarizeDurations(options.durationsMs)
  const counts = resolveCounts(options.counts, options.durationsMs.length)

  const result: PublicReadPerformanceResult = {
    proof: resolveProof(options.mode, deploymentVerified),
    goal: resolveGoal(options.mode, deploymentVerified),
    url: buildBenchmarkURL(options.baseURL, options.path),
    thresholdMs,
    summary,
    metrics: buildExtendedMetrics(options),
    counts,
    deploymentVerified,
    passed:
      counts.failed === 0 &&
      counts.valid > 0 &&
      options.durationsMs.length > 0 &&
      summary.p95Ms <= thresholdMs,
  }
  if (options.validationDurationsMs && options.validationDurationsMs.length > 0) {
    result.validationSummary = summarizeDurations(options.validationDurationsMs)
  }
  if (options.failures && options.failures.length > 0) {
    result.failures = options.failures
  }
  if (options.deploymentIdentity) {
    result.deploymentIdentity = options.deploymentIdentity
  }
  return result
}

export function buildRemotePublicReadReceiptTemplate(
  result: PublicReadPerformanceResult,
  command: string,
  measuredAt: string
): RemotePublicReadReceiptTemplate {
  if (result.proof !== 'deployed' || !result.deploymentVerified) {
    throw new Error('Remote public-read receipt requires deployed proof with verified deployment identity')
  }
  const template: RemotePublicReadReceiptTemplate = {
    url: result.url,
    command,
    measuredAt,
    p95Ms: result.summary.p95Ms,
    proof: 'deployed',
  }
  if (result.deploymentIdentity) {
    template.deploymentIdentity = result.deploymentIdentity
  }
  return template
}

function assertResponseStatus(response: Response): void {
  if (response.redirected) {
    throw new Error(`Unexpected redirect response: redirected to ${response.url || 'unintended endpoint'}`)
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Unexpected redirect response with HTTP ${response.status}`)
  }
  if (response.status !== 200) {
    throw new Error(`Expected HTTP 200, received HTTP ${response.status}`)
  }
}

function assertJsonContentType(response: Response): void {
  const contentType = response.headers.get('content-type') ?? ''
  const mimeType = contentType.split(';')[0]?.trim().toLowerCase()
  if (mimeType !== 'application/json') {
    throw new Error(`Expected application/json content-type, received ${contentType || 'none'}`)
  }
}

function parseJsonPayload(bodyText: string): Record<string, any> {
  let payload: any
  try {
    payload = JSON.parse(bodyText)
  } catch (err) {
    throw new Error(`Malformed JSON response: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('Expected JSON object payload in public response')
  }
  return payload
}

function assertNoBusinessError(payload: Record<string, any>): void {
  if ('error' in payload && Boolean(payload.error)) {
    const errorMsg = typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error)
    throw new Error(`Business error in public response: ${errorMsg}`)
  }
  if ('success' in payload && payload.success === false) {
    throw new Error(`Business error in public response: ${payload.error ?? 'unsuccessful'}`)
  }
}

function assertCollectionFixture(
  payload: Record<string, any>,
  expectation: PublicReadWorkloadExpectation
): void {
  const collectionSlugOrId = payload.collection?.slug ?? payload.collection?.id
  if (expectation.expectedCollection !== undefined && collectionSlugOrId !== expectation.expectedCollection) {
    throw new Error(
      `Fixture mismatch: expected collection '${expectation.expectedCollection}', received '${collectionSlugOrId}'`
    )
  }
}

function assertEntryFixture(
  payload: Record<string, any>,
  expectation: PublicReadWorkloadExpectation
): void {
  if (!payload.entry || typeof payload.entry !== 'object') {
    throw new Error(`Expected ${expectation.kind} payload to contain 'entry' object`)
  }
  if (expectation.expectedId !== undefined && payload.entry.id !== expectation.expectedId) {
    throw new Error(
      `Fixture mismatch: expected entry ID '${expectation.expectedId}', received '${payload.entry.id}'`
    )
  }
  if (expectation.expectedSlug !== undefined && payload.entry.slug !== expectation.expectedSlug) {
    throw new Error(
      `Fixture mismatch: expected entry slug '${expectation.expectedSlug}', received '${payload.entry.slug}'`
    )
  }
}

function assertListFixture(payload: Record<string, any>, expectation: PublicReadWorkloadExpectation): void {
  if (!Array.isArray(payload.entries)) {
    throw new Error("List payload missing 'entries' array")
  }
  if (typeof payload.total !== 'number') {
    throw new Error("List payload missing 'total' count")
  }
  if (payload.entries.length === 0) {
    if (!expectation.allowEmpty) {
      throw new Error('Unexpected empty list in public read response')
    }
    return
  }
  if (
    expectation.expectedId !== undefined &&
    !payload.entries.some((entry: any) => entry?.id === expectation.expectedId)
  ) {
    throw new Error(`Expected entry fixture ID '${expectation.expectedId}' not found in list response`)
  }
  if (
    expectation.expectedSlug !== undefined &&
    !payload.entries.some((entry: any) => entry?.slug === expectation.expectedSlug)
  ) {
    throw new Error(`Expected entry slug '${expectation.expectedSlug}' not found in list response`)
  }
}

function assertTenantMarker(
  payload: Record<string, any>,
  expectation: PublicReadWorkloadExpectation
): void {
  if (expectation.tenantMarker === undefined) return

  if (typeof payload.tenantId !== 'string') {
    const payloadString = JSON.stringify(payload)
    if (!payloadString.includes(expectation.tenantMarker)) {
      throw new Error(`Tenant marker '${expectation.tenantMarker}' not found in public read response`)
    }
    return
  }
  if (payload.tenantId !== expectation.tenantMarker) {
    throw new Error(
      `Tenant mismatch: expected tenant '${expectation.tenantMarker}', received '${payload.tenantId}'`
    )
  }
}

export function validatePublicReadResponse(
  response: Response,
  bodyText: string,
  expectation: PublicReadWorkloadExpectation
): void {
  assertResponseStatus(response)
  assertJsonContentType(response)

  const payload = parseJsonPayload(bodyText)

  assertNoBusinessError(payload)
  assertCollectionFixture(payload, expectation)

  if (expectation.kind === 'detail' || expectation.kind === 'singleton') {
    assertEntryFixture(payload, expectation)
  } else if (expectation.kind === 'list') {
    assertListFixture(payload, expectation)
  }

  assertTenantMarker(payload, expectation)
}

export function createWorkloadValidator(expectation: PublicReadWorkloadExpectation): PublicReadResponseValidator {
  return (response: Response, bodyText: string) => {
    validatePublicReadResponse(response, bodyText, expectation)
  }
}

export async function timeAndValidateRequest(options: {
  url: string
  validator: PublicReadResponseValidator
  fetchFn?: FetchLike
  timeoutMs?: number
}): Promise<TimedRequestResult> {
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 5000

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`)
      timeoutErr.name = 'TimeoutError'
      controller.abort(timeoutErr)
      reject(timeoutErr)
    }, timeoutMs)
  })

  const startedAt = performance.now()
  let response: Response
  let bodyText: string
  try {
    const executePromise = (async () => {
      const res = await fetchFn(options.url, { signal: controller.signal })
      const text = await res.text()
      return { res, text }
    })()

    const outcome = await Promise.race([executePromise, timeoutPromise])
    response = outcome.res
    bodyText = outcome.text
  } catch (err: any) {
    if (controller.signal.aborted || err?.name === 'TimeoutError') {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`)
      timeoutErr.name = 'TimeoutError'
      throw timeoutErr
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }

  const durationMs = roundMs(performance.now() - startedAt)

  const validationStartedAt = performance.now()
  options.validator(response, bodyText)
  const validationMs = roundMs(performance.now() - validationStartedAt)

  return {
    durationMs,
    validationMs,
    status: response.status,
  }
}

type RequestContext = {
  url: string
  validator: PublicReadResponseValidator
  fetchFn: FetchLike
  timeoutMs: number
}

type SampleMeasurements = {
  durationsMs: number[]
  validationDurationsMs: number[]
  failures: PublicReadFailure[]
  completed: number
}

function resolveWorkloadValidator(
  options: PublicReadPerformanceOptions,
  dependencies: RunPublicReadPerformanceDependencies
): PublicReadResponseValidator {
  const validator =
    dependencies.validator ??
    (options.expectation ? createWorkloadValidator(options.expectation) : undefined)

  if (!validator) {
    throw new Error('Public read performance proof requires workload expectation or validator')
  }
  return validator
}

function buildSampleFailure(iteration: number, err: any): PublicReadFailure {
  return {
    iteration,
    phase: 'sample',
    error: err instanceof Error ? err.message : String(err),
    timedOut: err?.name === 'TimeoutError' || /timed out/i.test(err?.message ?? ''),
    status: err?.status,
  }
}

function readHeapUsedBytes() {
  return typeof process !== 'undefined' && typeof process.memoryUsage === 'function'
    ? process.memoryUsage().heapUsed
    : 0
}

function computeThroughputRps(completed: number, totalElapsedMs: number) {
  return totalElapsedMs > 0 ? Number(((completed / totalElapsedMs) * 1000).toFixed(2)) : 0
}

async function runWarmupRequests(context: RequestContext, warmup: number) {
  for (let index = 0; index < warmup; index += 1) {
    await timeAndValidateRequest(context)
  }
}

async function collectSampleMeasurements(
  context: RequestContext,
  samples: number
): Promise<SampleMeasurements> {
  const durationsMs: number[] = []
  const validationDurationsMs: number[] = []
  const failures: PublicReadFailure[] = []
  let completed = 0

  for (let index = 0; index < samples; index += 1) {
    try {
      const timed = await timeAndValidateRequest(context)
      completed += 1
      durationsMs.push(timed.durationMs)
      validationDurationsMs.push(timed.validationMs)
    } catch (err: any) {
      if (err?.status !== undefined) {
        completed += 1
      }
      failures.push(buildSampleFailure(index, err))
    }
  }

  return { durationsMs, validationDurationsMs, failures, completed }
}

export async function runPublicReadPerformance(
  options: PublicReadPerformanceOptions,
  dependencies: RunPublicReadPerformanceDependencies = {}
): Promise<PublicReadPerformanceResult> {
  const validator = resolveWorkloadValidator(options, dependencies)
  const context: RequestContext = {
    url: buildBenchmarkURL(options.baseURL, options.path),
    validator,
    fetchFn: dependencies.fetchFn ?? fetch,
    timeoutMs: options.timeoutMs ?? 5000,
  }

  await runWarmupRequests(context, options.warmup)

  const memBefore = readHeapUsedBytes()
  const startedTotal = performance.now()
  const measurements = await collectSampleMeasurements(context, options.samples)

  const totalElapsedMs = performance.now() - startedTotal
  const memoryDeltaBytes = Math.max(0, readHeapUsedBytes() - memBefore)
  const throughputRps = computeThroughputRps(measurements.completed, totalElapsedMs)

  const counts: PublicReadCounts = {
    attempted: options.samples,
    completed: measurements.completed,
    valid: measurements.durationsMs.length,
    failed: measurements.failures.length,
  }

  return evaluatePublicReadTimings({
    ...options,
    durationsMs: measurements.durationsMs,
    validationDurationsMs:
      measurements.durationsMs.length > 0 ? measurements.validationDurationsMs : undefined,
    counts,
    failures: measurements.failures.length > 0 ? measurements.failures : undefined,
    throughputRps,
    memoryDeltaBytes,
  })
}

export async function main(args = Bun.argv.slice(2)) {
  const options = parsePublicReadPerformanceOptions(args)
  if (!options.expectation && options.mode === 'local' && options.path === localDefaultPath) {
    options.expectation = { kind: 'list', expectedCollection: 'posts', allowEmpty: true }
  }
  const result = await runPublicReadPerformance(options)
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exit(1)
}

if (import.meta.main) {
  await main()
}

