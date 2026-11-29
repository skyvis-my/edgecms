import { vi } from 'bun:test'

type ChainableDbOptions = {
  selectResults?: unknown[][]
  returningResult?: unknown[]
  onWhere?: (condition: unknown) => void
  // Repositories that feature-detect chain methods branch on the mock's shape:
  // assets.repository.ts:179 takes its legacy mock-select path only when `innerJoin`
  // is absent, so a chain that always exposes it silently changes the code under test.
  omitInnerJoin?: boolean
}

export function createChainableDb(opts: ChainableDbOptions) {
  const selectResults = opts.selectResults ?? [[]]
  const returningResult = opts.returningResult ?? []
  let selectCallIndex = 0

  const makeSelectChain = () => {
    const currentResult = selectResults[selectCallIndex] ?? []
    selectCallIndex++

    const chainBase: Record<string, unknown> = {
      from: vi.fn().mockReturnThis(),
      all: vi.fn().mockResolvedValue(currentResult),
      where: vi.fn(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      offset: vi.fn().mockReturnThis(),
    }
    if (!opts.omitInnerJoin) chainBase.innerJoin = vi.fn().mockReturnThis()

    const chain: Record<string, unknown> = Object.assign(
      Promise.resolve(currentResult),
      chainBase
    )
    chain.where = vi.fn((condition: unknown) => {
      opts.onWhere?.(condition)
      return chain
    })
    return chain
  }

  const returningPromise = Promise.resolve(returningResult)
  const mutationChain = {
    values: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockReturnValue(returningPromise),
  }

  return {
    select: vi.fn().mockImplementation(() => makeSelectChain()),
    insert: vi.fn().mockReturnValue(mutationChain),
    update: vi.fn().mockReturnValue(mutationChain),
    delete: vi.fn().mockReturnValue(mutationChain),
  }
}
