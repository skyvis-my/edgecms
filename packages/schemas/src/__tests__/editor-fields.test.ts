import { expect, test } from 'bun:test'
import {
  arrayValueAsText, buildArrayItemDefault, entryLabel, entrySearchText,
  fieldVariant, getLocaleValue, groupEditorFields, parseArrayValue, titleFieldFor,
} from '../editor'

test('a localized headline wins over earlier metadata, but hidden fields and the slug remain searchable', () => {
  const fields = [{ name: 'tags', type: 'array' }, { name: 'headline', type: 'text' }]
  const entry = {
    slug: 'new-post', status: 'draft',
    data: { headline: { en: 'News', fr: 'Actus' }, tags: ['travel', 'food'], privateNote: 'hidden' },
  }
  const title = titleFieldFor(fields)
  expect(entryLabel(entry, title)).toBe('News Actus')
  expect(entrySearchText(entry, fields)).toBe('new-post draft travel, food News Actus')
  expect(entryLabel({ ...entry, data: { headline: '  ' } }, title)).toBe('new-post')
})

test('a lone question can be a heading, while a structured body stays editable as body text', () => {
  const question = { name: 'question', type: 'text' }
  const body = { name: 'body', type: 'text' }
  expect(fieldVariant(question, titleFieldFor([question]))).toBe('title')
  expect(fieldVariant(body, titleFieldFor([body], false))).toBe('body')
  expect(fieldVariant({ name: 'content', type: 'json' }, undefined)).toBeUndefined()
})

test('localized fields preserve falsy values and start missing translations empty', () => {
  const values = { en: false, fr: 0 }
  expect(getLocaleValue(values, true, 'en')).toBe(false)
  expect(getLocaleValue(values, true, 'fr')).toBe(0)
  expect(getLocaleValue(values, true, 'ms')).toBe('')
  expect(getLocaleValue('legacy', true, 'en')).toBe('')
  expect(getLocaleValue(values, false, 'en')).toBe(values)
  expect(getLocaleValue(values, true)).toBe(values)
})

test('multiline arrays round trip typed values and discard invalid lines', () => {
  expect(parseArrayValue(arrayValueAsText([0, -1.25, null, 'bad', Infinity]), 'number')).toEqual([0, -1.25])
  expect(parseArrayValue(' TRUE\r\nno\nfalse ', 'boolean')).toEqual([true, false])
  expect(parseArrayValue(' a\n\n b ', 'text')).toEqual(['a', 'b'])
  expect(arrayValueAsText(null)).toBe('')
  expect(buildArrayItemDefault([{ name: 'title', type: 'text' }, { name: 'live', type: 'boolean' }]))
    .toEqual({ title: null, live: false })
})

test('metadata disclosure never hides required fields or leaves an empty editor', () => {
  const date = { name: 'date', type: 'date' }
  const title = { name: 'title', type: 'text' }
  const count = { name: 'count', type: 'number', required: true }
  const url = { name: 'url', type: 'url', localizable: true }
  expect(groupEditorFields([date, count, title, url])).toEqual({
    title, main: [title, count, url], details: [date],
  })
  expect(groupEditorFields([date]).main).toEqual([date])
  expect(groupEditorFields([date, title], { collapseMetadata: false }).main).toEqual([title, date])
})
