import { vi } from 'bun:test'

export type DbMockOptions = {
  selectResults: unknown[]
  returningResults: unknown[][]
}

export function createDbMock(opts: DbMockOptions) {
  let selectIndex = 0
  let returningIndex = 0

  const select = vi.fn().mockImplementation(() => {
    const result = opts.selectResults[selectIndex] ?? []
    selectIndex++

    const resolveResult = () => {
      if (result instanceof Error) return Promise.reject(result)
      return Promise.resolve(result)
    }

    const chainBase = {
      from: vi.fn(),
      where: vi.fn(),
      orderBy: vi.fn(),
      limit: vi.fn(),
      offset: vi.fn(),
      innerJoin: vi.fn(),
      leftJoin: vi.fn(),
      groupBy: vi.fn(),
      all: vi.fn().mockImplementation(resolveResult),
      as: vi.fn().mockReturnValue({}),
    }
    const awaitable = result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
    awaitable.catch(() => {})
    const chain = Object.assign(awaitable, chainBase)
    chainBase.from.mockReturnValue(chain)
    chainBase.where.mockReturnValue(chain)
    chainBase.orderBy.mockReturnValue(chain)
    chainBase.limit.mockReturnValue(chain)
    chainBase.offset.mockReturnValue(chain)
    chainBase.innerJoin.mockReturnValue(chain)
    chainBase.leftJoin.mockReturnValue(chain)
    chainBase.groupBy.mockReturnValue(chain)
    return chain
  })

  const mutationChain = {
    values: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockImplementation(() => {
      const result = opts.returningResults[returningIndex] ?? []
      returningIndex++
      return Promise.resolve(result)
    }),
  }

  return {
    select,
    insert: vi.fn().mockReturnValue(mutationChain),
    update: vi.fn().mockReturnValue(mutationChain),
    delete: vi.fn().mockReturnValue(mutationChain),
  }
}
