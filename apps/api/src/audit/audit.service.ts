import type { Database } from '@/database/db'
import type { AuditEventRow } from '@/database/schema'
import { logger } from '@/observability/logger'
import {
  AUDIT_GENESIS_HASH,
  AUDIT_PRUNE_ACTION,
  computeAuditHash,
  createAuditChainVerifier,
  redactAuditMetadata,
  subjectDigest,
  type AuditChainVerification,
} from './audit-chain'
import { auditRepository } from './audit.repository'

export const MIN_AUDIT_RETENTION_DAYS = 365
export const AUDIT_RETENTION_CHECK_INTERVAL = 100
const QUIET_CHAIN_CHECK_MS = 86_400_000
const MAX_APPEND_ATTEMPTS = 10
const VERIFY_PAGE_SIZE = 500
const MAX_EXPORT_PAGE_SIZE = 1000

export type AuditCategory =
  | 'command'
  | 'auth'
  | 'rbac'
  | 'super_admin'
  | 'privacy'
  | 'audit'
  | 'settings'

type AuditEventInput = {
  scope: string
  category: AuditCategory
  action: string
  outcome: 'success' | 'failure'
  actorId?: string | null
  actorSource: 'user' | 'ai' | 'system' | 'api_key' | string
  targetType?: string | null
  targetId?: string | null
  metadata?: Record<string, unknown>
  occurredAt?: string
}

type AppendOptions = {
  retentionDays?: number
  now?: () => Date
}

export function resolveAuditRetentionDays(raw: string | number | undefined): number {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(raw ?? '', 10)
  if (!Number.isFinite(parsed) || parsed < MIN_AUDIT_RETENTION_DAYS) {
    return MIN_AUDIT_RETENTION_DAYS
  }
  return Math.floor(parsed)
}

const UNIQUE_VIOLATION_RE = /UNIQUE constraint failed|SQLITE_CONSTRAINT/i
const MAX_CAUSE_DEPTH = 4

function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth += 1) {
    const message = current instanceof Error ? current.message : String(current)
    if (UNIQUE_VIOLATION_RE.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

async function buildRow(
  input: AuditEventInput,
  head: { seq: number; hash: string } | null,
  occurredAt: string
): Promise<AuditEventRow> {
  const base = {
    id: crypto.randomUUID(),
    scope: input.scope,
    seq: (head?.seq ?? 0) + 1,
    category: input.category,
    action: input.action,
    outcome: input.outcome,
    actorId: input.actorId ?? null,
    actorDigest: await subjectDigest(input.actorId),
    actorSource: input.actorSource,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    targetDigest: await subjectDigest(input.targetId),
    metadata: redactAuditMetadata(input.metadata ?? {}) as Record<string, unknown>,
    occurredAt,
    prevHash: head?.hash ?? AUDIT_GENESIS_HASH,
  }
  return { ...base, hash: await computeAuditHash(base) }
}

async function appendOnce(
  db: Database,
  input: AuditEventInput,
  occurredAt: string
): Promise<{ row: AuditEventRow; previousAt: string | null }> {
  for (let attempt = 1; ; attempt += 1) {
    const head = await auditRepository.findHead(db, input.scope)
    const row = await buildRow(input, head, occurredAt)
    try {
      await auditRepository.insert(db, row)
      return { row, previousAt: head?.occurredAt ?? null }
    } catch (err) {
      if (attempt >= MAX_APPEND_ATTEMPTS || !isUniqueViolation(err)) throw err
    }
  }
}

export const auditService = {
  async append(
    db: Database,
    input: AuditEventInput,
    options: AppendOptions = {}
  ): Promise<AuditEventRow> {
    const now = options.now?.() ?? new Date()
    const { row, previousAt } = await appendOnce(db, input, input.occurredAt ?? now.toISOString())
    const quietChain =
      previousAt !== null && now.getTime() - Date.parse(previousAt) > QUIET_CHAIN_CHECK_MS
    if (row.seq % AUDIT_RETENTION_CHECK_INTERVAL === 0 || quietChain) {
      await this.enforceRetention(db, input.scope, options).catch((err) => {
        logger.warn('audit_retention_failed', {
          scope: input.scope,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }
    return row
  },

  async recordSafely(
    db: Database,
    input: AuditEventInput,
    options: AppendOptions = {}
  ): Promise<AuditEventRow | null> {
    try {
      return await this.append(db, input, options)
    } catch (err) {
      logger.error('audit_event_write_failed', {
        scope: input.scope,
        action: input.action,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  },

  async enforceRetention(
    db: Database,
    scope: string,
    options: AppendOptions = {}
  ): Promise<{ prunedThroughSeq: number } | null> {
    const retentionDays = resolveAuditRetentionDays(options.retentionDays)
    const now = options.now?.() ?? new Date()
    const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString()
    const latestExpired = await auditRepository.findLatestBefore(db, scope, cutoff)
    if (!latestExpired) return null

    await appendOnce(
      db,
      {
        scope,
        category: 'audit',
        action: AUDIT_PRUNE_ACTION,
        outcome: 'success',
        actorSource: 'system',
        metadata: {
          prunedThroughSeq: latestExpired.seq,
          prunedThroughHash: latestExpired.hash,
          retentionDays,
          cutoff,
        },
      },
      now.toISOString()
    )
    await auditRepository.deleteThroughSeq(db, scope, latestExpired.seq)
    return { prunedThroughSeq: latestExpired.seq }
  },

  async exportPage(db: Database, scope: string, afterSeq: number, limit: number) {
    const pageSize = Math.min(Math.max(1, Math.floor(limit)), MAX_EXPORT_PAGE_SIZE)
    const rows = await auditRepository.listPage(db, scope, Math.max(0, afterSeq), pageSize)
    const events = rows.map((row) => ({
      ...row,
      metadata: redactAuditMetadata(row.metadata ?? {}) as Record<string, unknown>,
    }))
    const head = await auditRepository.findHead(db, scope)
    const nextCursor = rows.length === pageSize ? rows[rows.length - 1]!.seq : null
    const firstSeq = rows[0]?.seq ?? null
    const lastSeq = rows.length > 0 ? rows[rows.length - 1]!.seq : null
    // PE-288 (SAAS parity): per-page completeness so an exporter can prove
    // the page is contiguous and reaches the head.
    let contiguous = true
    for (let i = 1; i < rows.length; i += 1) {
      if (rows[i]!.seq !== rows[i - 1]!.seq + 1) {
        contiguous = false
        break
      }
    }
    return {
      scope,
      events,
      nextCursor,
      head,
      completeness: {
        pageEventCount: rows.length,
        afterSeq: Math.max(0, afterSeq),
        firstSeq,
        lastSeq,
        contiguous,
        reachesHead: nextCursor == null && (head == null || lastSeq === head.seq),
      },
    }
  },

  // PE-288 (SAAS parity): whole-scope completeness proof.
  async exportCompleteness(db: Database, scope: string) {
    const [eventCount, head, verification] = await Promise.all([
      auditRepository.countByScope(db, scope),
      auditRepository.findHead(db, scope),
      this.verify(db, scope),
    ])
    const countMatchesVerification = eventCount === verification.checked
    const headMatches =
      (head == null && verification.headSeq == null) ||
      (head != null &&
        verification.headSeq === head.seq &&
        verification.headHash === head.hash)
    return {
      scope,
      eventCount,
      head,
      verification,
      exportComplete: verification.valid && countMatchesVerification && headMatches,
    }
  },

  async verify(db: Database, scope: string): Promise<AuditChainVerification> {
    const verifier = createAuditChainVerifier(scope)
    let afterSeq = 0
    for (;;) {
      const rows = await auditRepository.listPage(db, scope, afterSeq, VERIFY_PAGE_SIZE)
      for (const row of rows) {
        if (!(await verifier.push(row))) return verifier.result()
      }
      if (rows.length < VERIFY_PAGE_SIZE) break
      afterSeq = rows[rows.length - 1]!.seq
    }
    return verifier.result()
  },
}
