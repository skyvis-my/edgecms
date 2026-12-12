/**
 * Shared embedding transport for RAG (ai/rag.service) and asset semantic
 * search (assets/vector-search). The two call sites previously carried
 * divergent copies of the same timeout/retry REST loop, the same model
 * constant, and different response-shape tolerance; this module owns the
 * wire behavior once, and each caller keeps its own input cap and vector
 * extractor so provenance/failure semantics do not change.
 */

export const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'
export const EMBEDDING_DIMENSION = 768

/**
 * Embedding outcome, told apart by provenance rather than collapsed to `null`.
 *
 * Callers must distinguish "this deployment has no AI credentials" (a normal
 * configuration) from "credentials exist and the call failed" (a transient
 * outage): treating the outage as unconfigured silently swaps a hash bag
 * into the real index (or drops the vector with no log) and corrupts search.
 */
export type EmbeddingOutcome =
  | { status: 'ok'; vector: number[] }
  | { status: 'unconfigured' }
  | { status: 'failed' }

export type EmbeddingEnv = {
  CF_API_TOKEN?: string
  CLOUDFLARE_ACCOUNT_ID?: string
}

export function isEmbeddingConfigured(env: EmbeddingEnv | undefined): boolean {
  return Boolean(env?.CF_API_TOKEN && env?.CLOUDFLARE_ACCOUNT_ID)
}

/**
 * Builds a deterministic mock embedding for tests / environments without
 * Workers AI. A character-hash bag: 768-shaped and normalized, which is
 * exactly why it must never be silently indexed as a model vector.
 */
export function createDeterministicEmbedding(
  text: string,
  vector: number[] = []
): number[] {
  vector.length = EMBEDDING_DIMENSION
  vector.fill(0)
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i)
    const idx = (charCode * 31 + i) % EMBEDDING_DIMENSION
    vector[idx] = ((vector[idx] ?? 0) + charCode / 255) % 1
  }
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0)) || 1
  for (let i = 0; i < vector.length; i++) {
    if (!vector[i]) continue
    const normalized = vector[i]! / magnitude
    const scaled = normalized * 1_000_000
    // Values are nonnegative. Only an exact half after scaling might
    // have rounded across a decimal tie, so preserve toFixed there.
    const rounded = Math.round(scaled)
    vector[i] = rounded - scaled === 0.5
      ? Number(normalized.toFixed(6))
      : rounded / 1_000_000
  }
  return vector
}

function toNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  if (value.every((entry) => typeof entry === 'number')) {
    return value as number[]
  }
  if (
    value.length > 0 &&
    Array.isArray(value[0]) &&
    (value[0] as unknown[]).every((v) => typeof v === 'number')
  ) {
    return value[0] as number[]
  }
  return null
}

/** Permissive extractor (asset search): accepts the documented response shapes. */
export function extractEmbedding(payload: unknown): number[] | null {
  const candidates: unknown[] = []
  if (payload && typeof payload === 'object') {
    const top = payload as Record<string, unknown>
    candidates.push(top.result)
    if (top.result && typeof top.result === 'object') {
      const nested = top.result as Record<string, unknown>
      candidates.push(nested.data)
      candidates.push(nested.embedding)
      candidates.push(nested[0])
    }
    candidates.push(top.data)
  }
  candidates.push(payload)

  for (const candidate of candidates) {
    const vector = toNumberArray(candidate)
    if (vector && vector.length > 0) {
      return vector
    }
  }
  return null
}

/** Strict extractor (RAG): only the documented `result.data[0]` shape counts. */
export function extractStrictEmbedding(payload: unknown): number[] | null {
  if (!payload || typeof payload !== 'object') return null
  const vec = (payload as { result?: { data?: unknown } }).result?.data as unknown[] | undefined
  const first = Array.isArray(vec) ? vec[0] : undefined
  return Array.isArray(first) && first.length > 0 ? (first as number[]) : null
}

export type FetchModelEmbeddingHooks = {
  onHttpFailure?: (status: number) => void
  onUnusable?: () => void
  onThrow?: (err: unknown) => void
}

const EMBEDDING_REQUEST_TIMEOUT_MS = 5000

/**
 * POSTs one text to the Workers AI REST embedding endpoint with a 5s timeout
 * and one retry on transient failure (transport error, timeout, 429, 5xx).
 * Deterministic failures (other 4xx, unusable body, wrong dimension when
 * `expectedDimension` is given) fail at once. Assumes credentials are
 * configured; callers check `isEmbeddingConfigured` first so the
 * unconfigured case keeps its own (deterministic or empty) semantics.
 */
export async function fetchModelEmbedding(
  env: EmbeddingEnv,
  text: string,
  options: {
    maxInputChars: number
    extract: (payload: unknown) => number[] | null
    expectedDimension?: number
    hooks?: FetchModelEmbeddingHooks
  }
): Promise<EmbeddingOutcome> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`
  // Slice before spend: the model truncates internally anyway, so sending
  // megabytes only buys latency and billed tokens.
  const body = JSON.stringify({ text: [text.slice(0, options.maxInputChars)] })
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), EMBEDDING_REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: controller.signal,
      })
      if (!response.ok) {
        options.hooks?.onHttpFailure?.(response.status)
        const retryable = response.status === 429 || response.status >= 500
        if (retryable && attempt === 0) continue
        return { status: 'failed' }
      }
      const vector = options.extract((await response.json()) as unknown)
      if (!vector) {
        options.hooks?.onUnusable?.()
        return { status: 'failed' }
      }
      if (options.expectedDimension !== undefined && vector.length !== options.expectedDimension) {
        options.hooks?.onUnusable?.()
        return { status: 'failed' }
      }
      return { status: 'ok', vector }
    } catch (err) {
      options.hooks?.onThrow?.(err)
      if (attempt === 0) continue
      return { status: 'failed' }
    } finally {
      clearTimeout(timer)
    }
  }
  return { status: 'failed' }
}
