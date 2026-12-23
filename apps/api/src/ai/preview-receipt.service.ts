import type { CommandEnvelope, PreviewReceiptRecord } from '@edgecms/schemas/commands'
import { logger } from '@/observability/logger'

const DEFAULT_RECEIPT_TTL_SECONDS = 900 // 15 minutes
const RECEIPT_KEY_PREFIX = 'preview_receipt:'

const MAX_MEMORY_RECEIPTS = 500
// In-memory fallback for local execution / tests without KV
const memoryReceiptStore = new Map<string, { receipt: PreviewReceiptRecord; expiresAtMs: number }>()

function pruneMemoryReceiptStoreIfNeeded(): void {
  const now = Date.now()
  if (memoryReceiptStore.size >= MAX_MEMORY_RECEIPTS) {
    for (const [key, entry] of memoryReceiptStore) {
      if (entry.expiresAtMs <= now) {
        memoryReceiptStore.delete(key)
      }
    }
  }
  while (memoryReceiptStore.size >= MAX_MEMORY_RECEIPTS) {
    const oldestKey = memoryReceiptStore.keys().next().value
    if (!oldestKey) break
    memoryReceiptStore.delete(oldestKey)
  }
}

/**
 * Receipt tenant normalization: engine/repository scope plumbing spells
 * the global partition 'global', but receipts minted on the global mount
 * historically carry no tenantId. Treat 'global' as the unscoped
 * partition when compared; receiptKvKey maps it back to the 'global'
 * key prefix so mint, verify, and consume agree. Real tenant ids are
 * never the string 'global'.
 */
function normalizeReceiptTenantId(tenantId?: string): string | undefined {
  return tenantId && tenantId !== 'global' ? tenantId : undefined
}

function receiptKvKey(tenantId: string | undefined, receiptId: string): string {
  // Global-mount receipts are keyed under the 'global' partition prefix:
  // mint and verify have always used `global:preview_receipt:<id>`, so the
  // consumed write must land there too (mcp-receipt-kv-key-parity.test.ts).
  const scope = normalizeReceiptTenantId(tenantId) ?? 'global'
  return `${scope}:${RECEIPT_KEY_PREFIX}${receiptId}`
}

export function __resetPreviewReceiptStoreForTests(): void {
  memoryReceiptStore.clear()
}

/**
 * Computes SHA-256 hex digest for a string or buffer.
 */
export async function sha256Hex(input: string | ArrayBuffer): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Canonical JSON serialization with recursively sorted object keys.
 */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`
  }
  const keys = Object.keys(value as Record<string, unknown>).sort()
  const entries: string[] = []
  for (const key of keys) {
    const val = (value as Record<string, unknown>)[key]
    if (val !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalStringify(val)}`)
    }
  }
  return `{${entries.join(',')}}`
}

/**
 * Normalizes commands into a canonical representation for cryptographic hashing.
 * Ignores ephemeral non-semantic fields (like top-level timestamp) while preserving
 * command type, payload, actor identity, and optimistic concurrency version.
 */
// R26 #2: actor SOURCE is execution-channel detail, not plan identity.
// Receipts minted over admin/sync envelopes must survive an MCP replay
// that re-owns the actor to the server 'ai' actor (and vice versa), so
// the hash binds userId only and normalizes source to 'ai' recursively
// (transaction sub-envelopes included). Receipts minted before this
// change over non-'ai' sources fail closed after deploy (short TTL).
function normalizeActorSource(value: unknown, stripEphemeral = false): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeActorSource(item, stripEphemeral))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) }
    const actor = out.actor as { userId?: unknown; source?: unknown } | undefined
    // R27 P3: envelope-scoped normalization. Only envelope-shaped objects
    // (actor + payload/type) have their source folded; domain payload
    // objects that merely carry an actor-shaped field keep their own
    // semantics. Recursion follows the envelope channels (payload,
    // payload.commands) so transaction sub-envelopes are covered.
    const envelopeLike =
      'actor' in out && ('payload' in out || 'type' in out)
    // R28 P2 (A11): strip ephemeral execution fields on envelope-like
    // objects at every depth — sub-envelopes are hashed verbatim, so a
    // replay-side dryRun:false stamp (MCP) diverged the parent hash.
    // Hash-canonicalization only (stripEphemeral): stored envelopes keep
    // their full shape (timestamp etc. are schema-required on read-back).
    if (envelopeLike && stripEphemeral) {
      for (const ephemeral of [
        'dryRun',
        'timestamp',
        'idempotencyKey',
        'previewReceipt',
        'transactionId',
      ]) {
        delete out[ephemeral]
      }
    }
    if (
      envelopeLike &&
      actor &&
      typeof actor === 'object' &&
      'userId' in actor &&
      'source' in actor
    ) {
      out.actor = { ...actor, source: 'ai' }
    }
    if ('payload' in out) {
      out.payload = normalizeActorSource(out.payload, stripEphemeral)
    }
    if (Array.isArray(out.commands)) {
      out.commands = normalizeActorSource(out.commands, stripEphemeral)
    }
    return out
  }
  return value
}

export function canonicalizeCommandEnvelopes(commands: CommandEnvelope[]): string {
  const normalized = commands.map((cmd) => ({
    type: cmd.type,
    payload: normalizeActorSource(cmd.payload, true),
    actor: {
      userId: cmd.actor.userId,
      source: 'ai',
    },
    optimisticVersion: cmd.optimisticVersion,
  }))
  return canonicalStringify(normalized)
}

/**
 * Computes the SHA-256 digest of a set of command envelopes.
 */
export async function computeCommandsHash(commands: CommandEnvelope[]): Promise<string> {
  const canonical = canonicalizeCommandEnvelopes(commands)
  return sha256Hex(canonical)
}

export interface CreatePreviewReceiptOptions {
  commands: CommandEnvelope[]
  userId: string
  tenantId?: string
  explanation?: string
  ttlSeconds?: number
  kv?: KVNamespace
}

/**
 * Generates an immutable preview receipt for staged commands.
 */
export async function createPreviewReceipt(
  options: CreatePreviewReceiptOptions
): Promise<PreviewReceiptRecord> {
  const { commands, userId, tenantId: rawTenantId, ttlSeconds = DEFAULT_RECEIPT_TTL_SECONDS, kv } = options
  const tenantId = normalizeReceiptTenantId(rawTenantId)
  const hash = await computeCommandsHash(commands)
  const receiptId = `rcpt_${crypto.randomUUID()}`
  const now = new Date()
  const createdAt = now.toISOString()
  const expiresAtMs = now.getTime() + ttlSeconds * 1000
  const expiresAt = new Date(expiresAtMs).toISOString()

  // Deep-clone and embed receiptId into command envelopes for tracking
  // R27 P2: store the NORMALIZED envelopes (the shape the hash binds),
  // not the raw staged ones — minting over raw actors while verifying over
  // normalized ones made tx replay compare mismatched shapes.
  const stagedCommands: CommandEnvelope[] = commands.map((cmd) => ({
    ...(normalizeActorSource(cmd) as CommandEnvelope),
    actor: {
      userId: cmd.actor.userId,
      source: 'ai' as const,
    },
    previewReceipt: receiptId,
  }))

  const record: PreviewReceiptRecord = {
    receiptId,
    hash,
    commands: stagedCommands,
    userId,
    ...(tenantId ? { tenantId } : {}),
    ...(options.explanation ? { explanation: options.explanation } : {}),
    createdAt,
    expiresAt,
  }

  // Store in memory
  pruneMemoryReceiptStoreIfNeeded()
  memoryReceiptStore.set(receiptId, { receipt: record, expiresAtMs })

  // Store in KV if available
  if (kv && typeof kv.put === 'function') {
    try {
      const kvKey = receiptKvKey(tenantId, receiptId)
      await kv.put(kvKey, JSON.stringify(record), { expirationTtl: ttlSeconds })
    } catch (err) {
      // R18 P2-15: non-fatal (in-memory fallback present) but never
      // silent — a KV put failure makes the receipt valid only on this
      // isolate, and cross-isolate verifies fail as RECEIPT_NOT_FOUND.
      logger.warn('preview_receipt_kv_put_failed', {
        tenantId: tenantId ?? 'global',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return record
}

export interface VerifyReceiptResult {
  valid: boolean
  error?:
    | 'RECEIPT_NOT_FOUND'
    | 'RECEIPT_EXPIRED'
    | 'RECEIPT_ALREADY_USED'
    | 'ACTOR_MISMATCH'
    | 'TENANT_MISMATCH'
    | 'HASH_MISMATCH'
  message?: string
  receipt?: PreviewReceiptRecord
  // R8 P1#1 (MAIN parity): indices into receipt.commands matched.
  matchedIndices?: number[]
}

/**
 * Marks a preview receipt as consumed to prevent replay attacks.
 *
 * KV is the cross-isolate authority: when a KV binding is available the
 * consumed flag is persisted to KV BEFORE this function reports success
 * (`true`). The in-memory copy is only a cache. Returns `false` when KV
 * persistence failed (memory is still marked so same-isolate replay stays
 * blocked, but other isolates may not observe the consumption yet).
 */
export async function markPreviewReceiptConsumed(
  receiptId: string,
  kv?: KVNamespace,
  tenantId?: string,
  // R8 P1#1 (MAIN parity): consume only these positions.
  indices?: readonly number[]
): Promise<boolean> {
  const now = new Date().toISOString()
  const memoryEntry = memoryReceiptStore.get(receiptId)
  const applyConsumption = (record: PreviewReceiptRecord) => {
    if (indices && indices.length > 0) {
      const merged = new Set([...(record.consumedIndices ?? []), ...indices])
      record.consumedIndices = [...merged].sort((a, b) => a - b)
      if (merged.size >= record.commands.length) {
        record.consumedAt = now
      }
    } else {
      record.consumedAt = now
    }
  }

  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') {
    const kvKey = receiptKvKey(tenantId, receiptId)
    try {
      const raw = await kv.get(kvKey)
      const record: PreviewReceiptRecord | null = raw
        ? (JSON.parse(raw) as PreviewReceiptRecord)
        : (memoryEntry?.receipt ?? null)
      if (record) {
        applyConsumption(record)
        // R16 P13: preserve the receipt's full validity window — a fixed
        // 300s write truncated sibling commands still valid until expiresAt.
        const remainingTtl = Math.max(
          60,
          Math.ceil((new Date(record.expiresAt).getTime() - Date.now()) / 1000)
        )
        await kv.put(kvKey, JSON.stringify(record), { expirationTtl: remainingTtl })
      }
    } catch {
      // KV unavailable: degrade to memory-only consumption. Cross-isolate
      // replay protection is reduced until KV recovers; never report success.
      if (memoryEntry) {
        applyConsumption(memoryEntry.receipt)
      }
      return false
    }
    if (memoryEntry) {
      applyConsumption(memoryEntry.receipt)
    }
    return true
  }

  if (memoryEntry) {
    applyConsumption(memoryEntry.receipt)
  }
  return true
}


/**
 * R25 A05 (MAIN parity): ALL positions whose canonical hash matches the
 * envelope; the engine allocates the first matching free ledger slot.
 */
export async function findReceiptCommandIndices(
  receiptId: string,
  kv: KVNamespace | undefined,
  tenantId: string | undefined,
  envelope: CommandEnvelope
): Promise<number[]> {
  const receipt = await getPreviewReceipt(receiptId, kv, tenantId)
  if (!receipt) return []
  const targetHash = await computeCommandsHash([envelope])
  const hashes = await Promise.all(receipt.commands.map((cmd) => computeCommandsHash([cmd])))
  const indices: number[] = []
  hashes.forEach((hash, index) => {
    if (hash === targetHash) indices.push(index)
  })
  return indices
}

/**
 * Retrieves a preview receipt. KV is the authority when available: a single
 * KV get decides (so a consumption marked by another isolate is always
 * observed); the in-memory store is only a cache / no-KV fallback.
 */
export async function getPreviewReceipt(
  receiptId: string,
  kv?: KVNamespace,
  tenantId?: string
): Promise<PreviewReceiptRecord | null> {
  if (kv && typeof kv.get === 'function') {
    try {
      const kvKey = receiptKvKey(tenantId, receiptId)
      const raw = await kv.get(kvKey)
      if (raw) {
        const parsed = JSON.parse(raw) as PreviewReceiptRecord
        // Refresh the local cache from the authoritative record.
        pruneMemoryReceiptStoreIfNeeded()
        memoryReceiptStore.set(receiptId, {
          receipt: parsed,
          expiresAtMs: new Date(parsed.expiresAt).getTime(),
        })
        return parsed
      }
    } catch {
      // KV unavailable: fall through to the memory cache below.
    }
  }

  const memoryEntry = memoryReceiptStore.get(receiptId)
  if (memoryEntry) {
    return memoryEntry.receipt
  }

  return null
}

/**
 * Verifies that a preview receipt is valid, unexpired, matches the actor/tenant,
 * has not already been executed (replay check), and possesses an uncorrupted cryptographic SHA-256 hash.
 */
export async function verifyPreviewReceipt(options: {
  receiptId: string
  userId: string
  tenantId?: string
  kv?: KVNamespace
  commandsToVerify?: CommandEnvelope[]
}): Promise<VerifyReceiptResult> {
  const { receiptId, userId, tenantId, kv, commandsToVerify } = options
  const receipt = await getPreviewReceipt(receiptId, kv, tenantId)

  if (!receipt) {
    return {
      valid: false,
      error: 'RECEIPT_NOT_FOUND',
      message: `Preview receipt '${receiptId}' was not found or has expired`,
    }
  }

  // Expiration check
  if (new Date(receipt.expiresAt).getTime() <= Date.now()) {
    return {
      valid: false,
      error: 'RECEIPT_EXPIRED',
      message: `Preview receipt '${receiptId}' has expired`,
    }
  }

  // Replay protection check
  if (receipt.consumedAt) {
    return {
      valid: false,
      error: 'RECEIPT_ALREADY_USED',
      message: `Preview receipt '${receiptId}' has already been executed (replay prevented)`,
    }
  }

  // Actor boundary check
  if (receipt.userId !== userId) {
    return {
      valid: false,
      error: 'ACTOR_MISMATCH',
      message: `Preview receipt '${receiptId}' belongs to a different actor`,
    }
  }

  // Tenant boundary check
  const receiptTenant = normalizeReceiptTenantId(receipt.tenantId) ?? null
  const expectedTenant = normalizeReceiptTenantId(tenantId) ?? null
  if (receiptTenant !== expectedTenant) {
    return {
      valid: false,
      error: 'TENANT_MISMATCH',
      message: `Preview receipt '${receiptId}' belongs to a different tenant scope`,
    }
  }

  // Integrity hash verification against stored commands
  const computedHash = await computeCommandsHash(receipt.commands)
  if (computedHash !== receipt.hash) {
    return {
      valid: false,
      error: 'HASH_MISMATCH',
      message: 'Preview receipt integrity verification failed (stored commands hash corrupted)',
    }
  }

  // Optional: check caller-provided commands if passed.
  // Contract with the engine: `commandsToVerify` must be the canonical plan the
  // receipt was minted over. For a transaction that is the staged TOP-LEVEL
  // array — `[transactionParent]`, since createPreviewReceipt hashes exactly
  // what it was handed — and the engine verifies against the parent envelope
  // first (commands/engine.ts:verifyTransactionReceiptSafely). The subset branch
  // below stays for receipts whose staged commands are replayed individually.
  let matchedIndices: number[] | undefined
  if (commandsToVerify && commandsToVerify.length > 0) {
    if (commandsToVerify.length === receipt.commands.length) {
      const callerHash = await computeCommandsHash(commandsToVerify)
      if (callerHash !== receipt.hash) {
        return {
          valid: false,
          error: 'HASH_MISMATCH',
          message: 'Supplied commands do not match preview receipt hash (divergence detected)',
        }
      }
      matchedIndices = commandsToVerify.map((_, index) => index)
    } else {
      // Subset verification (e.g. executing individual commands from a multi-command receipt)
      const storedHashes = await Promise.all(
        receipt.commands.map((cmd) => computeCommandsHash([cmd]))
      )
      const usedPositions = new Set<number>(receipt.consumedIndices ?? [])
      matchedIndices = []
      for (const cmd of commandsToVerify) {
        const cmdHash = await computeCommandsHash([cmd])
        const position = storedHashes.findIndex(
          (hash, index) => hash === cmdHash && !usedPositions.has(index)
        )
        if (position < 0) {
          return {
            valid: false,
            error: 'HASH_MISMATCH',
            message: 'Supplied command is not contained in preview receipt (divergence detected)',
          }
        }
        usedPositions.add(position)
        matchedIndices.push(position)
      }
    }

    // R8 P1#1 (MAIN parity): positional replay protection.
    const consumedIndices = new Set(receipt.consumedIndices ?? [])
    const alreadyUsed = matchedIndices.find((index) => consumedIndices.has(index))
    if (alreadyUsed !== undefined) {
      return {
        valid: false,
        error: 'RECEIPT_ALREADY_USED',
        message: `Preview receipt '${receiptId}' command at position ${alreadyUsed} has already been executed (replay prevented)`,
      }
    }
  }

  return {
    valid: true,
    receipt,
    matchedIndices,
  }
}
