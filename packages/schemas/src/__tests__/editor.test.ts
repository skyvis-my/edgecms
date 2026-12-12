import { expect, it } from 'bun:test'

it('loads the editor schema exports without a dynamic compiler under script-src self', async () => {
  const FunctionConstructor = globalThis.Function
  try {
    globalThis.Function = new Proxy(FunctionConstructor, {
      apply() { throw new EvalError('dynamic execution blocked by CSP') },
      construct() { throw new EvalError('dynamic execution blocked by CSP') },
    })
    const editor = await import('../editor')
    expect(editor.FIELD_TYPES).toContain('text')
    for (const type of editor.supportedSectionBlockTypes) {
      expect(editor.createDefaultSectionBlock(type, 'test')).toMatchObject({ id: 'test', type })
    }
  } finally {
    globalThis.Function = FunctionConstructor
  }
})
