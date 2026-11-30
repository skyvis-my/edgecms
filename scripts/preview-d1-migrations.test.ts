import { expect, test } from 'bun:test'
import { previewD1Migrations } from './preview-d1-migrations'

test('returns only pending migration files in order', () => {
  expect(previewD1Migrations([{ results: [{ name: '0001_init.sql' }] }], [
    '0003_index.sql', '0001_init.sql', 'meta', '0002_entries.sql',
  ])).toEqual([
    { name: '0002_entries.sql', status: 'Pending' },
    { name: '0003_index.sql', status: 'Pending' },
  ])
})

test('blocks a database with an applied migration absent from the release candidate', () => {
  expect(() => previewD1Migrations([
    { results: [{ name: '0001_init.sql' }, { name: '0002_other_product.sql' }] },
  ], ['0001_init.sql', '0002_entries.sql'])).toThrow('0002_other_product.sql')
})

test('distinguishes an empty migration ledger from a malformed D1 response', () => {
  expect(previewD1Migrations([{ results: [] }], ['0001_init.sql'])).toEqual([
    { name: '0001_init.sql', status: 'Pending' },
  ])
  for (const result of [[], [{}], [{ results: [{ name: null }] }]]) {
    expect(() => previewD1Migrations(result, [])).toThrow('Invalid D1 migration ledger')
  }
})
