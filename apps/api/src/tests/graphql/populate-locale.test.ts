import { describe, expect, it } from 'bun:test'
import {
  localizePopulatedTargets,
  type CollectionLocaleMeta,
} from '@/graphql/graphql-schema.builder'

const authorFields = [
  { name: 'name', localizable: true, type: 'text' },
  { name: 'bio', localizable: false, type: 'text' },
]
const bookFields = [{ name: 'title', localizable: true, type: 'text' }]

// Test fixtures carry only the locale-relevant field props; cast once.
const collectionById = new Map([
  ['authors', { fields: authorFields, defaultLocale: 'en' }],
  ['books', { fields: bookFields, defaultLocale: 'fr' }],
]) as unknown as Map<string, CollectionLocaleMeta>

function target(overrides: Record<string, unknown>) {
  return {
    id: 'a1',
    collectionId: 'authors',
    slug: 'ada',
    status: 'published',
    version: 1,
    data: { name: { en: 'Ada', fr: 'Ada FR' } },
    ...overrides,
  }
}

describe('localizePopulatedTargets (R42 PE-172)', () => {
  it('flattens a single populated target with its own collection locale', () => {
    const out = localizePopulatedTargets({ author: target({}) }, 'fr', collectionById)
    expect((out.author as { data: { name: unknown } }).data.name).toBe('Ada FR')
  })

  it('flattens every target in a one-to-many array', () => {
    const out = localizePopulatedTargets(
      {
        authors: [
          target({ id: 'a1' }),
          target({ id: 'a2', data: { name: { en: 'Grace', fr: 'Grace FR' } } }),
        ],
      },
      'fr',
      collectionById
    )
    const authors = out.authors as Array<{ data: { name: unknown } }>
    expect(authors.map((a) => a.data.name)).toEqual(['Ada FR', 'Grace FR'])
  })

  it('falls back to the target collection defaultLocale, not the root locale', () => {
    const out = localizePopulatedTargets(
      {
        book: target({
          id: 'b1',
          collectionId: 'books',
          data: { title: { en: 'Title EN', fr: 'Titre FR' } },
        }),
      },
      'de',
      collectionById
    )
    // books.defaultLocale is fr, so a missing de falls back to fr.
    expect((out.book as { data: { title: unknown } }).data.title).toBe('Titre FR')
  })

  it('recurses into depth-2 populated targets', () => {
    const inner = target({ id: 'a9', data: { name: { en: 'Inner', fr: 'Interne' } } })
    const book = target({
      id: 'b1',
      collectionId: 'books',
      data: { title: { en: 'T', fr: 'T FR' }, editor: inner },
    })
    const out = localizePopulatedTargets({ book }, 'fr', collectionById)
    const outBook = out.book as { data: { editor: { data: { name: unknown } } } }
    expect(outBook.data.editor.data.name).toBe('Interne')
  })

  it('leaves stored id strings and plain JSON content untouched', () => {
    const jsonValue = { collectionId: 'authors', note: 'not a row' }
    const out = localizePopulatedTargets(
      { author: 'a1', related: ['a1', 'a2'], payload: jsonValue },
      'fr',
      collectionById
    )
    expect(out.author).toBe('a1')
    expect(out.related).toEqual(['a1', 'a2'])
    expect(out.payload).toBe(jsonValue)
  })

  it('leaves entry-shaped objects with an unknown collection untouched', () => {
    const alien = target({ collectionId: 'unknown-collection' })
    const out = localizePopulatedTargets({ thing: alien }, 'fr', collectionById)
    expect(out.thing).toBe(alien)
  })
})
