import { describe, expect, it } from 'bun:test'
import { computeFallbackChain, flattenLocaleFields } from '../../shared/locale'

const LOCALIZABLE_TITLE = [{ name: 'title', localizable: true }]

describe('locale.ts branch coverage', () => {
  describe('computeFallbackChain', () => {
    describe('customFallbacks lookup', () => {
      it('skips the lookup when customFallbacks is omitted', () => {
        expect(computeFallbackChain('fr-CA', 'en')).toEqual(['fr-CA', 'fr', 'en'])
      })

      it('skips the lookup when customFallbacks has no entry for the target', () => {
        expect(computeFallbackChain('es', 'en', { fr: ['de'] })).toEqual(['es', 'en'])
      })

      it('iterates when customFallbacks has an entry for the target', () => {
        expect(computeFallbackChain('sr-RS', 'en', { 'sr-RS': ['hr', 'sl'] })).toEqual([
          'sr-RS',
          'hr',
          'sl',
          'sr',
          'en',
        ])
      })

      it('accepts an empty custom fallback array without adding entries', () => {
        expect(computeFallbackChain('nl', 'nl', { nl: [] })).toEqual(['nl'])
      })

      it('places custom fallbacks before the base tag and the default locale', () => {
        expect(computeFallbackChain('pt-BR', 'en', { 'pt-BR': ['pt-PT'] })).toEqual([
          'pt-BR',
          'pt-PT',
          'pt',
          'en',
        ])
      })
    })

    describe('base tag extraction', () => {
      it('splits on the first dash for a two-segment tag', () => {
        expect(computeFallbackChain('zh-Hans-CN', 'en')).toEqual(['zh-Hans-CN', 'zh', 'en'])
      })

      it('skips the base tag when the target has no dash', () => {
        expect(computeFallbackChain('de', 'fr')).toEqual(['de', 'fr'])
      })

      it('skips the base tag when it is an empty string', () => {
        expect(computeFallbackChain('-x', 'en')).toEqual(['-x', 'en'])
      })
    })

    describe('add() falsy guard', () => {
      it('omits an empty target locale', () => {
        expect(computeFallbackChain('', 'en')).toEqual(['en'])
      })

      it('omits an empty default locale', () => {
        expect(computeFallbackChain('fr', '')).toEqual(['fr'])
      })

      it('omits empty fallback entries supplied by customFallbacks', () => {
        expect(computeFallbackChain('de-AT', 'en', { 'de-AT': ['', 'de-CH'] })).toEqual([
          'de-AT',
          'de-CH',
          'de',
          'en',
        ])
      })

      it('reads customFallbacks through the empty target key', () => {
        expect(computeFallbackChain('', '', { '': ['en'] })).toEqual(['en'])
      })

      it('returns an empty chain when every input is empty', () => {
        expect(computeFallbackChain('', '')).toEqual([])
      })
    })

    describe('add() seen guard', () => {
      it('deduplicates the target when it equals the default', () => {
        expect(computeFallbackChain('en', 'en')).toEqual(['en'])
      })

      it('deduplicates custom fallbacks that repeat the target', () => {
        expect(computeFallbackChain('fr-CA', 'en', { 'fr-CA': ['fr-CA'] })).toEqual([
          'fr-CA',
          'fr',
          'en',
        ])
      })

      it('deduplicates custom fallbacks that repeat each other', () => {
        expect(
          computeFallbackChain('de-CH', 'en', { 'de-CH': ['de-DE', 'de-DE', 'gsw'] })
        ).toEqual(['de-CH', 'de-DE', 'gsw', 'de', 'en'])
      })

      it('deduplicates a custom fallback equal to the base tag', () => {
        expect(computeFallbackChain('fr-CA', 'en', { 'fr-CA': ['fr'] })).toEqual([
          'fr-CA',
          'fr',
          'en',
        ])
      })

      it('deduplicates a custom fallback equal to the default locale', () => {
        expect(computeFallbackChain('nb-NO', 'en', { 'nb-NO': ['en'] })).toEqual([
          'nb-NO',
          'en',
          'nb',
        ])
      })
    })
  })

  describe('flattenLocaleFields', () => {
    describe('localizable object resolution', () => {
      it('uses the first chain candidate and stops iterating', () => {
        const data = { title: { 'fr-CA': 'Bonjour du Canada', fr: 'Bonjour', en: 'Hello' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'fr-CA', 'en')
        expect(result).toEqual({ title: 'Bonjour du Canada' })
      })

      it('skips a chain candidate whose key is absent', () => {
        const data = { title: { fr: 'Bonjour', en: 'Hello' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'fr-CA', 'en')
        expect(result).toEqual({ title: 'Bonjour' })
      })

      it('skips a chain candidate whose value is explicitly null', () => {
        const data = { title: { 'fr-CA': null, fr: undefined, en: 'Hello' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'fr-CA', 'en')
        expect(result).toEqual({ title: 'Hello' })
      })

      it('resolves null when no chain candidate has a value', () => {
        const data = { title: { es: 'Hola' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'de', 'en')
        expect(result).toEqual({ title: null })
      })

      it('resolves falsy-but-present values instead of skipping them', () => {
        const zero = flattenLocaleFields({ title: { de: 0 } }, LOCALIZABLE_TITLE, 'de', 'en')
        const blank = flattenLocaleFields({ title: { de: '' } }, LOCALIZABLE_TITLE, 'de', 'en')
        const off = flattenLocaleFields({ title: { de: false } }, LOCALIZABLE_TITLE, 'de', 'en')
        expect(zero).toEqual({ title: 0 })
        expect(blank).toEqual({ title: '' })
        expect(off).toEqual({ title: false })
      })

      it('resolves an object-valued locale entry as-is', () => {
        const data = { title: { de: { nested: true } } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'de', 'en')
        expect(result).toEqual({ title: { nested: true } })
      })

      it('honours custom fallbacks threaded through the chain', () => {
        const data = { title: { 'fr-FR': 'Titre metropole', fr: 'Titre generique' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'fr-CA', 'en', {
          'fr-CA': ['fr-FR'],
        })
        expect(result).toEqual({ title: 'Titre metropole' })
      })

      it('resolves null when the fallback chain is empty', () => {
        const data = { title: { en: 'Hello' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, '', '')
        expect(result).toEqual({ title: null })
      })

      it('resolves null when the locale value has no keys', () => {
        const data = { title: {} }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'fr', 'en')
        expect(result).toEqual({ title: null })
      })
    })

    describe('pass-through branch', () => {
      it('passes through a field with no definition in fields', () => {
        const data = { meta: { en: 'Raw' }, title: { en: 'Hi' } }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'en', 'en')
        expect(result).toEqual({ meta: { en: 'Raw' }, title: 'Hi' })
      })

      it('passes through a locale object for a non-localizable field', () => {
        const fields = [{ name: 'title', localizable: false }]
        const data = { title: { en: 'Hi' } }
        const result = flattenLocaleFields(data, fields, 'en', 'en')
        expect(result).toEqual({ title: { en: 'Hi' } })
      })

      it('matches the definition by name rather than position', () => {
        const fields = [
          { name: 'slug', localizable: false },
          { name: 'title', localizable: true },
        ]
        const data = { slug: 'hello', title: { fr: 'Bonjour' } }
        const result = flattenLocaleFields(data, fields, 'fr', 'en')
        expect(result).toEqual({ slug: 'hello', title: 'Bonjour' })
      })

      it('passes through an array value even for a localizable field', () => {
        const fields = [{ name: 'tags', localizable: true }]
        const data = { tags: ['a', 'b'] }
        const result = flattenLocaleFields(data, fields, 'en', 'en')
        expect(result).toEqual({ tags: ['a', 'b'] })
      })

      it('passes through primitive values for a localizable field', () => {
        const data = { title: 'plain string' }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'en', 'en')
        expect(result).toEqual({ title: 'plain string' })
      })

      it('passes through falsy values for a localizable field', () => {
        const fields = [
          { name: 'a', localizable: true },
          { name: 'b', localizable: true },
          { name: 'c', localizable: true },
          { name: 'd', localizable: true },
        ]
        const data = { a: null, b: '', c: 0, d: false }
        const result = flattenLocaleFields(data, fields, 'en', 'en')
        expect(result).toEqual({ a: null, b: '', c: 0, d: false })
      })

      it('keeps keys whose value is undefined', () => {
        const data = { title: undefined }
        const result = flattenLocaleFields(data, LOCALIZABLE_TITLE, 'en', 'en')
        expect('title' in result).toBe(true)
        expect(result.title).toBeUndefined()
      })

      it('preserves every input key in the output', () => {
        const fields = [
          { name: 'title', localizable: true },
          { name: 'slug', localizable: false },
        ]
        const data = { title: { en: 'Hi' }, slug: 'hi', extra: { en: 'Kept' } }
        const result = flattenLocaleFields(data, fields, 'en', 'en')
        expect(Object.keys(result)).toEqual(['title', 'slug', 'extra'])
      })

      it('returns an empty object for empty data', () => {
        expect(flattenLocaleFields({}, LOCALIZABLE_TITLE, 'en', 'en')).toEqual({})
      })
    })
  })
})
