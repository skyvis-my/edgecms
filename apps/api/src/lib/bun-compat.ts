import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

export { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, mock, spyOn }

export const vi = {
  fn: mock,
  mock: mock.module,
  spyOn: spyOn,
  mocked: <T>(item: T) => item,
  clearAllMocks: () => {
    // Best effort
  },
  stubGlobal: (name: string, value: any) => {
    // @ts-ignore
    globalThis[name] = value
  },
  importActual: async <T = any>(path: string): Promise<T> => {
    return import(path) as Promise<T>
  },
}

export type Mock = any
