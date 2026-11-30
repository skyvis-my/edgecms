/**
 * Round-5 lane c1-ai-import-apply — apply must project LIVE review state.
 *
 * Defects pinned here (verified against apps/api/src/ai/imports.service.ts before
 * any edit):
 *  - item 1 (High): dry-run hashed the array it had just built and persisted that
 *    same array into `dry_run_payload_json`; apply re-read only the set row
 *    (`findSuggestionSet`), compared the caller hash against the stored hash, then
 *    rebuilt `commands` FROM THE STORED ARRAY and re-hashed those same bytes. The
 *    staleness branch (`Dry-run payload is stale`) was therefore unreachable — no
 *    test in this repo could reach it — so suggestion rows rejected or edited
 *    after the dry-run were applied from the stale payload anyway.
 *  - item 2 (Medium): `suggestionSet.status === 'applied'` was never checked, so a
 *    second Apply re-executed every command, and a partial apply recorded nothing
 *    that could tell a retry which commands had already landed.
 *  - item 3 (Medium): dry-run destructured `{ rows }` from a `perPage: 100,
 *    status: 'accepted'` window and threw the `total` it had in hand away, so
 *    accepted suggestion 101+ silently became no command while the set was stamped
 *    applied.
 *
 * `executeCommand` is the live-content write boundary (it is what creates and
 * updates entries), so the assertions are on the envelopes handed to it — that is
 * the observable equivalent of "zero entries were created" with the engine stubbed
 * out. Real SQLite backs every row read, so the projection is proven against
 * genuine `ai_suggestions` state rather than a mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import { aiImportBatches, aiSuggestionSets, aiSuggestions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const mockExecuteCommand = vi.fn()

vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

const { aiImportService } = await import(`../../ai/imports.service?lane=c1&bypass=${Date.now()}`)
const { aiImportsRepository } = await import(`../../ai/imports.repository?lane=c1&bypass=${Date.now()}`)
const { computeCommandsHash } = await import(`../../ai/preview-receipt.service?lane=c1&bypass=${Date.now()}`)

const TENANT = 'tenant-c1'
const BATCH = 'c1-batch-1'
const SET = 'c1-set-1'
const USER = 'user-c1'
const kv = {} as KVNamespace
const stamp = (n: number) => new Date(2026, 0, 1, 0, 0, n).toISOString()

let harness: RealD1Harness
let db: Database

/** Envelopes that actually reached the command engine, in call order. */
function executedEnvelopes(): CommandEnvelope[] {
  return mockExecuteCommand.mock.calls.map((call) => call[1] as CommandEnvelope)
}

function successfulOutcome(index: number) {
  return {
    commandId: `cmd-${index}`,
    type: 'createEntry',
    status: 'success' as const,
    executedAt: stamp(index),
  }
}

function failedOutcome(index: number) {
  return {
    commandId: `cmd-${index}`,
    type: 'createEntry',
    status: 'failed' as const,
    error: { code: 'SEED_FAILURE', message: 'simulated apply failure' },
    executedAt: stamp(index),
  }
}

async function seedBatchAndSet(): Promise<void> {
  await db.insert(aiImportBatches).values({
    id: BATCH,
    tenantId: TENANT,
    createdByUserId: USER,
    status: 'ready_for_review',
    intent: 'import product copy',
    targetCollectionSlug: 'products',
    sourceCount: 1,
    createdAt: stamp(0),
    updatedAt: stamp(0),
  })
  await db.insert(aiSuggestionSets).values({
    id: SET,
    batchId: BATCH,
    tenantId: TENANT,
    status: 'ready',
    model: 'deterministic-mvp',
    createdAt: stamp(0),
    updatedAt: stamp(0),
  })
}

async function seedAccepted(count: number, titleOf: (index: number) => string) {
  await db.insert(aiSuggestions).values(
    Array.from({ length: count }, (_, i) => ({
      id: `c1-sug-${i}`,
      suggestionSetId: SET,
      tenantId: TENANT,
      status: 'accepted' as const,
      operation: 'create_entry' as const,
      targetCollectionId: 'collection-1',
      targetCollectionSlug: 'products',
      fieldPath: 'title',
      locale: 'en',
      sourceLocale: 'en',
      suggestedValueJson: { title: titleOf(i) },
      confidence: 90,
      citationsJson: [],
      createdAt: stamp(i + 1),
      updatedAt: stamp(i + 1),
    }))
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  mockExecuteCommand.mockImplementation(async (_ctx: unknown, _envelope: CommandEnvelope) =>
    successfulOutcome(executedEnvelopes().length)
  )
  harness = await createRealD1()
  db = createDb(harness.db)
  await seedBatchAndSet()
})

afterEach(() => harness?.close())

describe('applySuggestionSet projects the accepted rows, not the stored dry-run array (c1 item 1)', () => {
  it('RED-GUARD: dry-run stores the payload it hashed, so a rows-only rebuild is observable', async () => {
    await seedAccepted(1, () => 'Widget')
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    expect(dry.commands).toHaveLength(1)
    const stored = await aiImportsRepository.findSuggestionSet(db, SET, TENANT)
    expect(stored?.dryRunPayloadJson).toHaveLength(1)
  })

  it('refuses apply when a suggestion was rejected after the dry-run and hands the engine nothing', async () => {
    await seedAccepted(2, (i) => `Widget ${i}`)
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    expect(mockExecuteCommand).toHaveBeenCalledTimes(2)

    await aiImportsRepository.updateSuggestion(db, 'c1-sug-0', TENANT, { status: 'rejected' })
    mockExecuteCommand.mockClear()

    await expect(
      aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    ).rejects.toThrow(/stale/i)
    expect(executedEnvelopes()).toHaveLength(0)
  })

  it('never applies the pre-edit value when editedValueJson changed after the dry-run', async () => {
    await seedAccepted(1, () => 'Old title')
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)

    await aiImportsRepository.updateSuggestion(db, 'c1-sug-0', TENANT, {
      editedValueJson: { title: 'Brand new title' },
    })
    mockExecuteCommand.mockClear()

    let thrown: unknown
    let outcome: { commands: CommandEnvelope[] } | undefined
    try {
      outcome = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    } catch (err) {
      thrown = err
    }

    if (thrown) {
      expect(String(thrown)).toMatch(/stale/i)
      expect(executedEnvelopes()).toHaveLength(0)
      return
    }
    // Accepted alternative: the CURRENT row value is applied, never the stale one.
    const data = (outcome?.commands[0]?.payload as { data?: Record<string, unknown> })?.data
    expect(data?.title).toBe('Brand new title')
    expect(JSON.stringify(outcome?.commands)).not.toContain('Old title')
  })

  it('still applies the reviewed rows when nothing changed after the dry-run', async () => {
    await seedAccepted(2, (i) => `Widget ${i}`)
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    mockExecuteCommand.mockClear()

    const applied = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(applied.status).toBe('applied')
    expect(executedEnvelopes()).toHaveLength(2)
    expect(executedEnvelopes().every((envelope) => envelope.dryRun === false)).toBe(true)
  })
})

describe('apply replay and partial failure (c1 item 2)', () => {
  it('refuses to apply a set that is already applied', async () => {
    await seedAccepted(1, () => 'Widget')
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    const first = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(first.status).toBe('applied')
    const executedAfterFirst = executedEnvelopes().length

    await expect(
      aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    ).rejects.toThrow(/already applied/i)
    expect(executedEnvelopes()).toHaveLength(executedAfterFirst)
  })

  it('does not re-execute a command that already succeeded when a partial apply is retried', async () => {
    await seedAccepted(2, (i) => `Widget ${i}`)
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)

    let calls = 0
    mockExecuteCommand.mockImplementation(async () => {
      calls += 1
      // Apply #1: command 1 lands, command 2 fails and stops the loop.
      return calls === 2 ? failedOutcome(calls) : successfulOutcome(calls)
    })
    mockExecuteCommand.mockClear()

    const partial = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(partial.status).toBe('partial_failure')
    const firstPass = executedEnvelopes()
    expect(firstPass).toHaveLength(2)

    // Retry with everything else fixed: the successful command must not run twice.
    mockExecuteCommand.mockImplementation(async () => successfulOutcome(99))
    mockExecuteCommand.mockClear()
    const retry = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(retry.status).toBe('applied')

    const retried = executedEnvelopes()
    expect(retried).toHaveLength(1)
    expect(retried[0]?.payload).toEqual(firstPass[1]?.payload)
    // One successful command per suggestion, across both passes.
    const appliedSet = await aiImportsRepository.findSuggestionSet(db, SET, TENANT)
    const cursor = (appliedSet?.commandResultJson ?? []) as Array<{
      status: string
      commandHash?: string
      commandId?: string
    }>
    const successes = cursor.filter((entry) => entry.status === 'success')
    expect(successes).toHaveLength(2)
    expect(new Set(successes.map((entry) => entry.commandHash)).size).toBe(2)
    // Carried-forward entries are the ORIGINAL outcomes: an id invented for the cursor would
    // be written to aiImportBatches.appliedCommandId and point at nothing in the ledger.
    const ids = successes.map((entry) => entry.commandId)
    expect(ids.every((id) => typeof id === 'string' && id.startsWith('cmd-'))).toBe(true)
    expect(JSON.stringify(cursor)).not.toContain('already-applied')
  })

  it('does not let one success skip a second canonically identical command', async () => {
    // Two accepted rows with the same title project to commands whose canonical digests are
    // equal, so a cursor keyed on a SET of hashes would mark both done after one success.
    await seedAccepted(2, () => 'Same title')
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)

    let calls = 0
    mockExecuteCommand.mockImplementation(async () => {
      calls += 1
      return calls === 2 ? failedOutcome(calls) : successfulOutcome(calls)
    })
    mockExecuteCommand.mockClear()

    const partial = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(partial.status).toBe('partial_failure')
    expect(
      partial.commandResults.filter((result: { status: string }) => result.status === 'success')
    ).toHaveLength(1)

    mockExecuteCommand.mockImplementation(async () => successfulOutcome(77))
    mockExecuteCommand.mockClear()
    const retry = await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    expect(retry.status).toBe('applied')
    expect(retry.skippedCount).toBe(1)
    // The twin of the command that already landed still has to run.
    expect(executedEnvelopes()).toHaveLength(1)
  })

  it('reports the command that actually landed rather than the first of the set', async () => {
    await seedAccepted(1, () => 'Widget')
    const dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    mockExecuteCommand.mockImplementation(async () => ({
      commandId: 'cmd-final',
      type: 'createEntry',
      status: 'success' as const,
      executedAt: stamp(1),
    }))
    await aiImportService.applySuggestionSet(db, kv, SET, dry.dryRunHash, USER, TENANT)
    const [batch] = await db
      .select()
      .from(aiImportBatches)
      .where(eq(aiImportBatches.id, BATCH))
    expect(batch?.appliedCommandId).toBe('cmd-final')
  })
})

describe('empty review state (c1 item 2 follow-up)', () => {
  it('refuses to preview, and to mark applied, a set with nothing accepted', async () => {
    await expect(
      aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    ).rejects.toThrow(/no accepted suggestions/i)
    expect(mockExecuteCommand).not.toHaveBeenCalled()

    // A set whose stored digest of an empty plan predates the dry-run guard must still not
    // report the batch as applied without executing anything.
    const emptyHash = await computeCommandsHash([])
    await aiImportsRepository.updateSuggestionSet(db, SET, TENANT, {
      status: 'dry_run_ready',
      dryRunHash: emptyHash,
      dryRunPayloadJson: [],
    })
    await expect(
      aiImportService.applySuggestionSet(db, kv, SET, emptyHash, USER, TENANT)
    ).rejects.toThrow(/no accepted suggestions/i)

    const [batch] = await db.select().from(aiImportBatches).where(eq(aiImportBatches.id, BATCH))
    expect(batch?.status).toBe('ready_for_review')
    expect(batch?.appliedCommandId).toBeNull()
    expect(executedEnvelopes()).toHaveLength(0)
  })
})

describe('accepted-suggestion window (c1 item 3)', () => {
  it('dry-run either covers every accepted suggestion or refuses — never a silent 100', async () => {
    const TOTAL = 101
    await seedAccepted(TOTAL, (i) => `Widget ${i}`)

    let thrown: unknown
    let dry: { commands: CommandEnvelope[]; dryRunHash: string } | undefined
    try {
      dry = await aiImportService.dryRunSuggestionSet(db, kv, SET, USER, TENANT)
    } catch (err) {
      thrown = err
    }

    if (thrown) {
      expect(String(thrown)).toMatch(/101/)
      expect(mockExecuteCommand).not.toHaveBeenCalled()
      return
    }
    expect(dry?.commands).toHaveLength(TOTAL)
    expect(executedEnvelopes()).toHaveLength(TOTAL)
  })
})
