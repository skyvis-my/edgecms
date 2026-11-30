/**
 * Round-5 root landing (lane d4's CROSS_LANE item): the public value-length cap must
 * not be inherited by the admin entry list.
 *
 * `MAX_VALUE_LEN = 100` exists because a public filter value is hashed into the
 * snapshot cache key, so an unbounded value is a key the caller invents. Lane d4
 * widened that cap from `contains`-only to every operator (correct, and it closed
 * the collision surface), but `GET /api/admin/entries` calls the same
 * `parsePublicFilters` (entries.controller.ts:55) and turns any parse error into a
 * 400. Admin reads are never written to the snapshot cache, so on that path the cap
 * has no threat behind it and only removes capability: searching an exact value
 * longer than 100 characters used to work and started failing.
 *
 * Fix shape: the cap becomes a parameter, defaulted to the public value so nothing
 * on the public path changes, with `null` meaning "this surface does not mint cache
 * keys from these values". The public default is asserted unchanged below -- the cap
 * ratchets only upward or stays put.
 */
import { describe, expect, it } from 'bun:test'
import type { SQL } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import {
  MAX_FILTERS,
  MAX_IN_VALUES,
  MAX_VALUE_LEN,
  buildDrizzleConditions,
  parsePublicFilters,
} from '@/public/query-filter'

const LONG = 'x'.repeat(120)

/** Bound parameter values inside a generated drizzle condition. */
const dialect = new SQLiteSyncDialect()
function boundValues(condition: unknown): string {
  return JSON.stringify(dialect.sqlToQuery(condition as SQL).params)
}

describe('public filter value cap is a parameter, not a global', () => {
  it('keeps rejecting over-long values on the default (public) parse', () => {
    const parsed = parsePublicFilters({ 'filter[data.title][eq]': LONG })

    expect(parsed.filters).toEqual([])
    expect(parsed.errors.join(' ')).toContain(`exceeds max length ${MAX_VALUE_LEN}`)
  })

  it('accepts over-long values when the caller declares no cache-key exposure', () => {
    const parsed = parsePublicFilters({ 'filter[data.title][eq]': LONG }, { valueMaxLen: null })

    expect(parsed.errors).toEqual([])
    expect(parsed.filters).toEqual([{ field: 'data.title', operator: 'eq', value: LONG }])
  })

  it('applies an explicit cap for callers that want a different bound', () => {
    const parsed = parsePublicFilters({ 'filter[data.title][eq]': 'x'.repeat(60) }, { valueMaxLen: 50 })

    expect(parsed.filters).toEqual([])
    expect(parsed.errors.join(' ')).toContain('exceeds max length 50')
  })

  it('does not silently truncate a `contains` needle the caller was allowed to send', () => {
    // The parser rejects >cap values, and buildSingleCondition truncates the needle
    // to the same bound; with no cap there must be no truncation either, or an admin
    // substring search returns matches for a string it never asked about.
    const parsed = parsePublicFilters(
      { 'filter[data.body][contains]': `${LONG}-tail` },
      { valueMaxLen: null }
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.filters[0]?.value).toBe(`${LONG}-tail`)

    // Same option must reach the SQL builder: `contains` truncates its needle to the
    // cap, so an uncapped parse paired with a capped build would search for a
    // different string than the one the caller sent.
    const uncapped = buildDrizzleConditions(parsed.filters, { valueMaxLen: null })
    expect(boundValues(uncapped[0])).toContain('%' + LONG + '-tail%')

    const capped = buildDrizzleConditions([
      { field: 'data.body', operator: 'contains' as const, value: `${LONG}-tail` },
    ])
    expect(boundValues(capped[0])).not.toContain(LONG)
    expect(boundValues(capped[0])).toContain('%' + 'x'.repeat(MAX_VALUE_LEN) + '%')
  })

  it('keeps the structural caps regardless of the value cap', () => {
    // Widening value length must not relax list width or condition count: those
    // bound statement size, which the admin path shares with the public one.
    const inList = Array.from({ length: MAX_IN_VALUES + 1 }, (_, i) => `v-${i}`).join(',')
    const parsed = parsePublicFilters(
      { 'filter[data.tag][in]': inList },
      { valueMaxLen: null }
    )
    expect(parsed.filters).toEqual([])
    expect(parsed.errors.join(' ')).toContain(`at most ${MAX_IN_VALUES} values`)

    const many: Record<string, string> = {}
    for (let i = 0; i <= MAX_FILTERS; i += 1) many[`filter[data.f${i}][eq]`] = LONG
    const overflow = parsePublicFilters(many, { valueMaxLen: null })
    expect(overflow.errors.join(' ')).toContain(`Too many filter conditions. Max: ${MAX_FILTERS}`)
  })
})
