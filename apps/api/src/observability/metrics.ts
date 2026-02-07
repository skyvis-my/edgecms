const counters = new Map<string, number>()
let metricSink: ((name: string, labels: Record<string, string>, value: number) => void) | undefined

function normalizeKey(name: string, labels: Record<string, string>): string {
  const labelKey = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
  return `${name}|${labelKey}`
}

export function incrementMetric(name: string, labels: Record<string, string> = {}) {
  const key = normalizeKey(name, labels)
  const value = (counters.get(key) ?? 0) + 1
  counters.set(key, value)
  try {
    metricSink?.(name, labels, value)
  } catch {
    // Never let telemetry failures affect runtime behavior.
  }
}

export function getMetric(name: string, labels: Record<string, string> = {}): number {
  return counters.get(normalizeKey(name, labels)) ?? 0
}

export function setMetricSink(
  sink: ((name: string, labels: Record<string, string>, value: number) => void) | undefined
) {
  metricSink = sink
}

export function resetMetrics() {
  counters.clear()
  metricSink = undefined
}
