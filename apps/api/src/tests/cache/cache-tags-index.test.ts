import { expect, it } from 'bun:test'
import { createMigratedTestDb } from '../audit/audit-test-db'

it('uses an ordered range scan for the age-based cache tag sweep', () => {
  const { sqlite } = createMigratedTestDb()
  try {
    const plan = sqlite.query<{ detail: string }, [string, number]>(
      'EXPLAIN QUERY PLAN SELECT id FROM cache_tags WHERE createdAt < ? ORDER BY createdAt ASC LIMIT ?'
    ).all('2026-01-01', 200).map(row => row.detail).join('\n')
    expect(plan).toContain('cache_tags_created_at_idx')
    expect(plan).not.toContain('TEMP B-TREE')
  } finally {
    sqlite.close()
  }
})
