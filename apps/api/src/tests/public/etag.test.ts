import { describe, expect, it } from 'bun:test'
import { generateWeakETag } from '../../public/etag'

function fnv1a32(str: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

function etagForMarker(tag: string, marker: string): string {
  return `W/"${fnv1a32(`${tag}:${marker}`)}"`
}

describe('generateWeakETag', () => {
  // R42 PE-175: generatedAt is stripped from the marker — it is
  // regenerated per request, so variation by it defeats conditional GETs.
  describe('generatedAt handling', () => {
    it('ignores a string generatedAt (falls through to the JSON marker)', () => {
      expect(generateWeakETag('t:posts', { generatedAt: '2024-01-01T00:00:00.000Z' })).toBe(
        etagForMarker('t:posts', '{}')
      )
      expect(generateWeakETag('t:posts', { generatedAt: 'a', total: 1 })).toBe(
        generateWeakETag('t:posts', { generatedAt: 'b', total: 1 })
      )
    })

    it('ignores an empty or non-string generatedAt the same way', () => {
      expect(generateWeakETag('t:posts', { generatedAt: '' })).toBe(etagForMarker('t:posts', '{}'))
      expect(generateWeakETag('t:posts', { generatedAt: 1704067200000 })).toBe(
        etagForMarker('t:posts', '{}')
      )
    })

    it('prefers entry over generatedAt when both are present', () => {
      const payload = {
        generatedAt: 'stamp',
        entry: { id: 'e1', updatedAt: 'u1' },
        entries: [{ id: 'a' }],
        total: 9,
      }
      expect(generateWeakETag('t:all', payload)).toBe(etagForMarker('t:all', 'e1:u1'))
    })
  })

  describe('entry branch', () => {
    it('combines entry.id and entry.updatedAt', () => {
      expect(generateWeakETag('t:entry', { entry: { id: 'e1', updatedAt: '2024-02-02' } })).toBe(
        etagForMarker('t:entry', 'e1:2024-02-02')
      )
    })

    it('falls back to entry.version when updatedAt is absent', () => {
      expect(generateWeakETag('t:entry', { entry: { id: 'e1', version: 7 } })).toBe(
        etagForMarker('t:entry', 'e1:7')
      )
    })

    it('prefers updatedAt over version when both are present', () => {
      expect(
        generateWeakETag('t:entry', { entry: { id: 'e1', updatedAt: 'u1', version: 7 } })
      ).toBe(etagForMarker('t:entry', 'e1:u1'))
    })

    it('treats a null or empty updatedAt as present, not nullish', () => {
      expect(generateWeakETag('t:entry', { entry: { id: 'e1', updatedAt: null, version: 7 } })).toBe(
        etagForMarker('t:entry', 'e1:7')
      )
      expect(generateWeakETag('t:entry', { entry: { id: 'e1', updatedAt: '', version: 7 } })).toBe(
        etagForMarker('t:entry', 'e1:')
      )
    })

    it('yields an empty id and version segment for an entry with neither', () => {
      expect(generateWeakETag('t:entry', { entry: {} })).toBe(etagForMarker('t:entry', ':'))
    })

    it('stringifies numeric entry ids and version values', () => {
      expect(generateWeakETag('t:entry', { entry: { id: 42, version: 0 } })).toBe(
        etagForMarker('t:entry', '42:0')
      )
    })

    it('accepts an array as an entry because arrays are objects', () => {
      expect(generateWeakETag('t:entry', { entry: ['a', 'b'] })).toBe(etagForMarker('t:entry', ':'))
    })

    it('skips a null or missing entry and uses a later branch', () => {
      expect(generateWeakETag('t:entry', { entry: null, entries: [{ id: 'a', updatedAt: 'u' }] })).toBe(
        etagForMarker('t:entry', '1:a:u')
      )
      expect(generateWeakETag('t:entry', { entry: 'scalar-string' })).toBe(
        etagForMarker('t:entry', JSON.stringify({ entry: 'scalar-string' }))
      )
    })

    it('prefers entry over entries when both are present', () => {
      const payload = { entry: { id: 'e1', updatedAt: 'u1' }, entries: [{ id: 'a' }], total: 5 }
      expect(generateWeakETag('t:both', payload)).toBe(etagForMarker('t:both', 'e1:u1'))
    })
  })

  describe('entries branch', () => {
    it('uses total as the count segment when present', () => {
      expect(
        generateWeakETag('t:list', {
          entries: [{ id: 'a', updatedAt: 'u1' }, { id: 'b', version: 3 }],
          total: 9,
        })
      ).toBe(etagForMarker('t:list', '9:a:u1,b:3'))
    })

    it('falls back to entries.length when total is null or undefined', () => {
      expect(generateWeakETag('t:list', { entries: [{ id: 'a' }], total: undefined })).toBe(
        etagForMarker('t:list', '1:a:')
      )
      expect(generateWeakETag('t:list', { entries: [{ id: 'a' }, { id: 'b' }], total: null })).toBe(
        etagForMarker('t:list', '2:a:,b:')
      )
    })

    it('uses total of 0 rather than the array length', () => {
      expect(generateWeakETag('t:list', { entries: [{ id: 'a' }], total: 0 })).toBe(
        etagForMarker('t:list', '0:a:')
      )
    })

    it('renders each entry with updatedAt preferred over version', () => {
      expect(
        generateWeakETag('t:list', {
          entries: [{ id: 'a', updatedAt: 'u1', version: 1 }, { id: 'b', version: 2 }, { id: 'c' }],
        })
      ).toBe(etagForMarker('t:list', '3:a:u1,b:2,c:'))
    })

    it('stringifies non-object entries without a colon segment, mapping nullish to empty', () => {
      expect(
        generateWeakETag('t:list', { entries: ['raw', 42, null, undefined], total: 4 })
      ).toBe(etagForMarker('t:list', '4:raw,42,,'))
    })

    it('leaves an empty item-keys segment for an empty array', () => {
      expect(generateWeakETag('t:e', { entries: [] })).toBe(etagForMarker('t:e', '0:'))
      expect(generateWeakETag('t:e', { entries: [], total: 12 })).toBe(etagForMarker('t:e', '12:'))
    })

    it('includes entries past 25 in the marker (R40 PE-85: no cap)', () => {
      const head = Array.from({ length: 25 }, (_, i) => ({ id: `h${i}`, updatedAt: `u${i}` }))
      const marker = `25:${head.map((e) => `${e.id}:${e.updatedAt}`).join(',')}`
      const tag = 't:cap'
      const base = etagForMarker(tag, marker)
      expect(generateWeakETag(tag, { entries: head, total: 25 })).toBe(base)
      expect(generateWeakETag(tag, { entries: [...head, { id: 'x', updatedAt: 'xa' }], total: 25 })).not.toBe(
        base
      )
      expect(generateWeakETag(tag, { entries: [...head, { id: 'y', updatedAt: 'yb' }], total: 25 })).not.toBe(
        base
      )
    })

    it('counts every entry through the total fallback', () => {
      const head = Array.from({ length: 25 }, (_, i) => ({ id: `h${i}`, updatedAt: `u${i}` }))
      expect(generateWeakETag('t:cap', { entries: head })).toBe(
        etagForMarker('t:cap', `25:${head.map((e) => `${e.id}:${e.updatedAt}`).join(',')}`)
      )
      expect(generateWeakETag('t:cap', { entries: [...head, { id: 'x', updatedAt: 'xa' }] })).toBe(
        etagForMarker(
          't:cap',
          `26:${[...head, { id: 'x', updatedAt: 'xa' }].map((e) => `${e.id}:${e.updatedAt}`).join(',')}`
        )
      )
    })

    it('includes the 25th item', () => {
      const head = Array.from({ length: 24 }, (_, i) => ({ id: `h${i}`, updatedAt: `u${i}` }))
      const kept = [...head, { id: 'p24', updatedAt: 'u24' }]
      const marker = `25:${kept.map((e) => `${e.id}:${e.updatedAt}`).join(',')}`
      expect(generateWeakETag('t:cap', { entries: kept })).toBe(etagForMarker('t:cap', marker))
    })

    it('separates markers so list order is significant', () => {
      const a = { id: 'a', updatedAt: 'u1' }
      const b = { id: 'b', updatedAt: 'u2' }
      expect(generateWeakETag('t:list', { entries: [a, b], total: 2 })).not.toBe(
        generateWeakETag('t:list', { entries: [b, a], total: 2 })
      )
    })

    it('treats a non-array entries value as the json fallback', () => {
      expect(generateWeakETag('t:list', { entries: 'not-an-array' })).toBe(
        etagForMarker('t:list', JSON.stringify({ entries: 'not-an-array' }))
      )
    })
  })

  describe('json fallback branch', () => {
    it('stringifies a plain object with unknown keys', () => {
      expect(generateWeakETag('t:x', { other: 'fallback-json' })).toBe(
        etagForMarker('t:x', JSON.stringify({ other: 'fallback-json' }))
      )
    })

    it('stringifies an empty object', () => {
      expect(generateWeakETag('t:x', {})).toBe(etagForMarker('t:x', '{}'))
    })

    it('stringifies a top-level array through the fallback', () => {
      expect(generateWeakETag('t:arr', ['a', 'b'])).toBe(etagForMarker('t:arr', '["a","b"]'))
    })

    it('drops undefined-valued keys the same way JSON.stringify does', () => {
      expect(generateWeakETag('t:x', { a: 1, b: undefined })).toBe(etagForMarker('t:x', '{"a":1}'))
    })

    it('degrades to an empty marker when JSON.stringify throws on a circular object', () => {
      const circular: Record<string, unknown> = { name: 'loop' }
      circular.self = circular
      expect(generateWeakETag('t:circ', circular)).toBe(etagForMarker('t:circ', ''))
    })

    it('degrades to an empty marker when JSON.stringify throws on a bigint value', () => {
      const payload: Record<string, unknown> = { big: 10n }
      expect(generateWeakETag('t:big', payload)).toBe(etagForMarker('t:big', ''))
    })

    it('collapses a throwing payload onto the empty-marker etag', () => {
      const circular: Record<string, unknown> = { name: 'loop' }
      circular.self = circular
      // R42 PE-175: { generatedAt: '' } now markers '{}', not ''.
      expect(generateWeakETag('t:z', circular)).toBe(etagForMarker('t:z', ''))
    })
  })

  describe('non-object payload branch', () => {
    it('uses a string payload as the marker', () => {
      expect(generateWeakETag('t:s', 'plain-string')).toBe(etagForMarker('t:s', 'plain-string'))
    })

    it('stringifies a number payload', () => {
      expect(generateWeakETag('t:n', 42)).toBe(etagForMarker('t:n', '42'))
      expect(generateWeakETag('t:n', 0)).toBe(etagForMarker('t:n', '0'))
    })

    it('stringifies a boolean payload', () => {
      expect(generateWeakETag('t:b', true)).toBe(etagForMarker('t:b', 'true'))
      expect(generateWeakETag('t:b', false)).toBe(etagForMarker('t:b', 'false'))
    })

    it('maps null, undefined and empty string to an empty marker', () => {
      const empty = etagForMarker('t:x', '')
      expect(generateWeakETag('t:x', null)).toBe(empty)
      expect(generateWeakETag('t:x', undefined)).toBe(empty)
      expect(generateWeakETag('t:x', '')).toBe(empty)
    })

    it('stringifies a function payload', () => {
      const fn = () => 'called'
      expect(generateWeakETag('t:f', fn)).toBe(etagForMarker('t:f', String(fn)))
    })
  })

  describe('tag, formatting and determinism', () => {
    it('includes the tag so the same payload hashes differently per tag', () => {
      const payload = { generatedAt: 'now' }
      expect(generateWeakETag('t:a', payload)).not.toBe(generateWeakETag('t:b', payload))
      expect(generateWeakETag('t:a', payload)).toBe(etagForMarker('t:a', '{}')) // R42 PE-175
    })

    it('returns a weak validator in the W/"hex" form', () => {
      const etag = generateWeakETag('t:fmt', { generatedAt: 'now' })
      expect(etag).toMatch(/^W\/"[0-9a-f]+"$/)
      expect(etag.startsWith('W/"')).toBe(true)
      expect(etag.endsWith('"')).toBe(true)
    })

    it('is deterministic for repeated identical calls', () => {
      const payload = { entries: [{ id: 'a', updatedAt: 'u1' }], total: 1 }
      expect(generateWeakETag('t:d', payload)).toBe(generateWeakETag('t:d', payload))
    })

    it('is sensitive to key order because the fallback marker is raw JSON', () => {
      expect(generateWeakETag('t:o', { a: 1, b: 2 })).toBe(generateWeakETag('t:o', { a: 1, b: 2 }))
      expect(generateWeakETag('t:o', { a: 1, b: 2 })).not.toBe(generateWeakETag('t:o', { b: 2, a: 1 }))
    })

    it('produces a lowercase unsigned hex digest', () => {
      const digest = generateWeakETag('t:hex', 'seed-value').slice(3, -1)
      expect(digest).toMatch(/^[0-9a-f]{1,8}$/)
      expect(Number.isNaN(Number.parseInt(digest, 16))).toBe(false)
      expect(Number.parseInt(digest, 16) >= 0).toBe(true)
    })

    it('changes the etag when a payload field value changes', () => {
      const tag = 't:entry'
      expect(generateWeakETag(tag, { entry: { id: 'e1', updatedAt: 'v1' } })).not.toBe(
        generateWeakETag(tag, { entry: { id: 'e1', updatedAt: 'v2' } })
      )
    })
  })
})
