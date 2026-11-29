import { describe, expect, it } from 'bun:test'
import { parse } from 'graphql'
import { validateD1Guards } from './d1-guard'

describe('D1 guard introspection complexity (regression)', () => {
  it('counts __-prefixed fields toward complexity so introspection cannot bypass the guard', () => {
    const aliases = Array.from({ length: 60 }, (_, i) => `f${i}: name`).join('\n')
    const doc = parse(`query Introspect { __schema { types { ${aliases} } } }`)
    const result = validateD1Guards(doc, { maxDepth: 10, maxComplexity: 50 })
    expect(result.valid).toBe(false)
    expect(result.complexity).toBeGreaterThan(50)
    expect(result.error).toContain('complexity')
  })

  it('counts __typename selections', () => {
    const doc = parse('{ posts { id __typename } }')
    const result = validateD1Guards(doc)
    expect(result.complexity).toBe(3)
  })

  it('still allows modest introspection within limits (depth exempts meta fields)', () => {
    const doc = parse(`
      query IntrospectPostType {
        __type(name: "Post") {
          name
          fields { name type { name kind ofType { name kind ofType { name } } } }
        }
      }
    `)
    const result = validateD1Guards(doc, { maxDepth: 3 })
    expect(result.valid).toBe(true)
  })
})

describe('D1 guard variable-coerced pagination (regression)', () => {
  const query = 'query ListPosts($n: Int) { posts(perPage: $n) { id } }'

  it('applies the multiplier from coerced variable values', () => {
    const doc = parse(query)
    const result = validateD1Guards(doc, { maxComplexity: 5, variableValues: { n: 100 } })
    expect(result.valid).toBe(false)
    expect(result.complexity).toBe(11) // posts capped at 10 + id
    expect(result.error).toContain('complexity')
  })

  it('ignores variables when none are supplied (literal behavior unchanged)', () => {
    const doc = parse(query)
    const result = validateD1Guards(doc, { maxComplexity: 5 })
    expect(result.valid).toBe(true)
    expect(result.complexity).toBe(2)
  })

  it('coerces numeric strings and caps the multiplier at 10', () => {
    const doc = parse(query)
    const result = validateD1Guards(doc, { maxComplexity: 50, variableValues: { n: '500' } })
    expect(result.complexity).toBe(11)
  })

  it('still applies literal perPage multipliers', () => {
    const doc = parse('{ posts(perPage: 100) { id } }')
    const result = validateD1Guards(doc, { maxComplexity: 5 })
    expect(result.valid).toBe(false)
    expect(result.complexity).toBe(11)
  })

  it('does not penalize non-pagination variables or non-numeric values', () => {
    const doc = parse('query ListPosts($n: Int, $locale: String) { posts(perPage: $n, locale: $locale) { id } }')
    const result = validateD1Guards(doc, { variableValues: { n: null, locale: 'en' } })
    expect(result.complexity).toBe(2)
  })
})