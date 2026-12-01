/**
 * Wrangler drift test (R6-E): the platform retry ceiling constant baked into
 * apps/api/src/webhooks/queue-consumer.ts (PLATFORM_QUEUE_MAX_RETRIES) must
 * agree with every [[queues.consumers]].max_retries in apps/api/wrangler.toml.
 *
 * Why this test is the durable half of the fix:
 * Cloudflare routes a message to its dead_letter_queue once the delivery count
 * passes max_retries (Message.attempts starts at 1; max_retries counts retries
 * AFTER the initial delivery, so the final delivery has attempts =
 * max_retries + 1). The consumer's dead-letter gate uses
 * LAST_PLATFORM_DELIVERY_ATTEMPTS = PLATFORM_QUEUE_MAX_RETRIES + 1 to decide
 * when a retry would be a lie. If someone edits wrangler.toml and the constant
 * drifts low, exhausted deliveries retry past the ceiling and disappear into
 * the unconsumed DLQ with no dead_deliveries row; if it drifts high, messages
 * dead-letter a delivery earlier than configured. Either way the hole in the
 * "dead-letter record is always reachable" invariant reopens silently —
 * this test is what stops that.
 *
 * It also pins the documented relationship LAST_PLATFORM_DELIVERY_ATTEMPTS =
 * PLATFORM_QUEUE_MAX_RETRIES + 1 and that the consumer-side budget
 * QUEUE_MAX_RETRIES never exceeds the platform ceiling.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const consumer = await import(`../../webhooks/queue-consumer?bypass=${Date.now()}`)
const PLATFORM_QUEUE_MAX_RETRIES: number | undefined = consumer.PLATFORM_QUEUE_MAX_RETRIES
const LAST_PLATFORM_DELIVERY_ATTEMPTS: number | undefined = consumer.LAST_PLATFORM_DELIVERY_ATTEMPTS
const QUEUE_MAX_RETRIES: number | undefined = consumer.QUEUE_MAX_RETRIES

const WRANGLER_TOML = join(import.meta.dir, '..', '..', '..', 'wrangler.toml')

type ConsumerBlock = {
  table: string
  maxRetries?: number
  deadLetterQueue?: string
}

/**
 * Minimal TOML scan: collect max_retries / dead_letter_queue assignments that
 * appear inside any [[...queues.consumers]] table (default config plus every
 * [env.X] override), stopping each block at the next table header.
 */
function parseQueueConsumerBlocks(toml: string): ConsumerBlock[] {
  const blocks: ConsumerBlock[] = []
  let current: ConsumerBlock | null = null
  for (const rawLine of toml.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('[[') || (line.startsWith('[') && line.endsWith(']'))) {
      const tableName = line.replace(/^\[+\[?/, '').replace(/\]+\]?$/, '')
      // Matches queues.consumers and env.<name>.queues.consumers.
      current = /(^|\.)queues\.consumers$/.test(tableName) ? { table: tableName } : null
      if (current) blocks.push(current)
      continue
    }
    if (!current) continue
    const retries = /^max_retries\s*=\s*(\d+)(?=\s*(#|$))/.exec(line)
    if (retries) current.maxRetries = Number(retries[1])
    const dlq = /^dead_letter_queue\s*=\s*"([^"]+)"/.exec(line)
    if (dlq) current.deadLetterQueue = dlq[1]
  }
  return blocks
}

describe('wrangler queue consumer drift (R6-E)', () => {
  const blocks = parseQueueConsumerBlocks(readFileSync(WRANGLER_TOML, 'utf8'))

  it('finds all three webhook queue consumer blocks in wrangler.toml', () => {
    // default + env.staging + env.production. Fewer blocks means the test has
    // stopped looking at real config (renamed tables), which is itself drift.
    expect(blocks.length).toBeGreaterThanOrEqual(3)
  })

  it('exports the platform retry ceiling constant the consumer gates on', () => {
    expect(PLATFORM_QUEUE_MAX_RETRIES).toBeTypeOf('number')
    expect(LAST_PLATFORM_DELIVERY_ATTEMPTS).toBeTypeOf('number')
    expect(QUEUE_MAX_RETRIES).toBeTypeOf('number')
  })

  it('PLATFORM_QUEUE_MAX_RETRIES equals max_retries in EVERY queues.consumers block', () => {
    expect(PLATFORM_QUEUE_MAX_RETRIES).toBeDefined()
    for (const block of blocks) {
      expect(
        { table: block.table, maxRetries: block.maxRetries },
        `drift: ${block.table} sets a max_retries that queue-consumer.ts does not model`
      ).toEqual({ table: block.table, maxRetries: PLATFORM_QUEUE_MAX_RETRIES })
    }
  })

  it('every webhook consumer block configures a dead_letter_queue (the sink the final-delivery gate routes exhausted retries to)', () => {
    for (const block of blocks) {
      expect(
        block.deadLetterQueue,
        `drift: ${block.table} has no dead_letter_queue; exhausted messages would be deleted outright, and the loss log wording assumes a DLQ exists`
      ).toBeString()
    }
  })

  it('final delivery attempts follow the documented semantics: attempts = max_retries + 1', () => {
    // Cloudflare: Message.attempts starts at 1; max_retries counts retries
    // AFTER the initial delivery.
    expect(LAST_PLATFORM_DELIVERY_ATTEMPTS).toBe(
      (PLATFORM_QUEUE_MAX_RETRIES ?? 0) + 1
    )
  })

  it('consumer-side retry budget never promises more deliveries than the platform allows', () => {
    expect(QUEUE_MAX_RETRIES).toBeDefined()
    expect(LAST_PLATFORM_DELIVERY_ATTEMPTS).toBeDefined()
    // A delivery-side retry is only honest while attempts < the final delivery;
    // QUEUE_MAX_RETRIES must stay at or under the platform ceiling so the code
    // terminates before the platform silently hands the message to the DLQ.
    expect(QUEUE_MAX_RETRIES!).toBeLessThanOrEqual(PLATFORM_QUEUE_MAX_RETRIES!)
  })
})
