// Offline gate for Cloudflare workersInvocationsAdaptive windows. Include cold
// requests. A passing sample says nothing about traffic outside these windows.
type WorkerCpuRun = {
  version: string
  requests: number
  windows: {
    name: string
    requests: number
    worker: {
      dimensions: { scriptVersion: string; status: string; httpResponseStatus?: number }
      sum: { requests: number; errors: number }
      max: { cpuTime: number }
    }[]
  }[]
}

export function checkWorkerCpu(run: WorkerCpuRun): string[] {
  const failures: string[] = []
  let requests = 0
  if (!run.version || !Number.isSafeInteger(run.requests) || run.requests < 1) {
    return ['Missing Worker version or expected request count']
  }

  for (const window of run.windows) {
    let observed = 0
    let maximum = 0
    for (const { dimensions, sum, max } of window.worker) {
      const status = dimensions.httpResponseStatus
      if (dimensions.scriptVersion !== run.version || dimensions.status !== 'success' ||
          (status !== undefined && (status < 200 || status >= 400)) || sum.errors !== 0 ||
          !Number.isSafeInteger(sum.requests) || sum.requests < 1 ||
          !Number.isFinite(max?.cpuTime) || max.cpuTime < 0) {
        failures.push(`${window.name} has invalid or unsuccessful Worker observations`)
        continue
      }
      observed += sum.requests
      maximum = Math.max(maximum, max.cpuTime)
    }
    if (observed === 0 || observed !== window.requests) {
      failures.push(`${window.name} recorded ${observed} of ${window.requests} expected calls`)
    }
    if (maximum >= 10_000) failures.push(`${window.name} reached ${(maximum / 1000).toFixed(3)} ms CPU`)
    requests += observed
  }
  if (requests !== run.requests) failures.push(`Recorded ${requests} of ${run.requests} expected calls`)
  return failures
}

if (import.meta.main) {
  const [, , path, sample = 'candidate'] = Bun.argv
  if (!path) throw new Error('Usage: bun scripts/check-worker-cpu.ts <receipt.json> [sample]')
  const run = (await Bun.file(path).json()).runs[sample]
  if (!run) throw new Error(`Unknown sample ${sample}`)
  const failures = checkWorkerCpu(run)
  if (failures.length) {
    for (const message of failures) console.error(message)
    process.exitCode = 1
  } else {
    console.log(`${sample} passed the strict 10 ms CPU check for ${run.requests} observed requests`)
  }
}
