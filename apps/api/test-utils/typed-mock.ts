import { vi } from 'bun:test'
import type { CommandContext } from '@/commands/engine'
import type { Env } from '@/main'

type MockLikeFn = ReturnType<typeof vi.fn>
type MockedFn<T extends (...args: any[]) => any> = T & MockLikeFn
type MockedObj<T extends object> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? MockedFn<T[K]> : T[K]
}

export function asMockedFn<T extends (...args: any[]) => any>(fn: T) {
  return fn as MockedFn<T>
}

export function asMockedObj<T extends object>(obj: T) {
  return obj as MockedObj<T>
}

export function asCommandEnv(value: Partial<Env>): CommandContext['env'] {
  return value as CommandContext['env']
}
