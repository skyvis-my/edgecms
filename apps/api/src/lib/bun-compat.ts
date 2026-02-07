import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'

export { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, mock, spyOn }

type AnyFn = (...args: unknown[]) => unknown
type MockedShape<T> = T extends AnyFn
  ? ReturnType<typeof mock>
  : {
      [K in keyof T]: T[K] extends AnyFn ? ReturnType<typeof mock> : T[K]
    }

export const vi = {
  fn: mock,
  mock: mock.module,
  spyOn: spyOn,
  mocked: <T>(item: T): MockedShape<T> => item as MockedShape<T>,
  clearAllMocks: () => {
    // Best effort
  },
  stubGlobal: (name: string, value: unknown) => {
    // @ts-expect-error
    globalThis[name] = value
  },
  importActual: async <T = unknown>(path: string): Promise<T> => {
    return import(path) as Promise<T>
  },
}

export type Mock = ReturnType<typeof mock>
