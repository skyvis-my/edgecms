import {
  type ArgumentNode,
  type DocumentNode,
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql'

export interface D1GuardOptions {
  /** Maximum allowed query depth (default: 3) */
  maxDepth?: number
  /** Maximum allowed node complexity / field count (default: 50) */
  maxComplexity?: number
  /**
   * Coerced variable values for the operation. When provided, pagination
   * arguments passed as variables (e.g. perPage: $perPage) contribute their
   * real multiplier instead of being ignored.
   */
  variableValues?: Record<string, unknown>
}

export interface GuardValidationResult {
  valid: boolean
  depth: number
  complexity: number
  error?: string
}

const DEFAULT_MAX_DEPTH = 3
const DEFAULT_MAX_COMPLEXITY = 50

/**
 * Traverses a GraphQL Document AST to calculate maximum query depth
 * and field node complexity, protecting Cloudflare D1 from SQLite
 * recursion and CPU starvation.
 */
export function validateD1Guards(
  document: DocumentNode,
  options: D1GuardOptions = {}
): GuardValidationResult {
  const maxDepthAllowed = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxComplexityAllowed = options.maxComplexity ?? DEFAULT_MAX_COMPLEXITY

  // Extract fragments map
  const fragments = new Map<string, FragmentDefinitionNode>()
  const operations: OperationDefinitionNode[] = []

  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def)
    } else if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def)
    }
  }

  let overallMaxDepth = 0
  let totalComplexity = 0

  for (const op of operations) {
    const depth = calculateDepth(op.selectionSet, 1, fragments)
    if (depth > overallMaxDepth) {
      overallMaxDepth = depth
    }

    const opComplexity = calculateComplexity(op.selectionSet, fragments, new Set(), options.variableValues)
    totalComplexity += opComplexity
  }

  if (overallMaxDepth > maxDepthAllowed) {
    return {
      valid: false,
      depth: overallMaxDepth,
      complexity: totalComplexity,
      error: `Query depth of ${overallMaxDepth} exceeds the maximum depth limit of ${maxDepthAllowed}.`,
    }
  }

  if (totalComplexity > maxComplexityAllowed) {
    return {
      valid: false,
      depth: overallMaxDepth,
      complexity: totalComplexity,
      error: `Query complexity of ${totalComplexity} exceeds the maximum complexity limit of ${maxComplexityAllowed}.`,
    }
  }

  return {
    valid: true,
    depth: overallMaxDepth,
    complexity: totalComplexity,
  }
}

function calculateDepth(
  selectionSet: SelectionSetNode,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>()
): number {
  let maxDepth = currentDepth

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      // Ignore meta and introspection fields (__typename, __schema, __type, etc.)
      if (selection.name.value.startsWith('__')) {
        continue
      }

      if (selection.selectionSet) {
        const childDepth = calculateDepth(
          selection.selectionSet,
          currentDepth + 1,
          fragments,
          visitedFragments
        )
        if (childDepth > maxDepth) {
          maxDepth = childDepth
        }
      } else {
        if (currentDepth > maxDepth) {
          maxDepth = currentDepth
        }
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const fragmentDepth = calculateDepth(
        selection.selectionSet,
        currentDepth,
        fragments,
        visitedFragments
      )
      if (fragmentDepth > maxDepth) {
        maxDepth = fragmentDepth
      }
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value
      if (!visitedFragments.has(fragName)) {
        visitedFragments.add(fragName)
        const fragment = fragments.get(fragName)
        if (fragment) {
          const fragmentDepth = calculateDepth(
            fragment.selectionSet,
            currentDepth,
            fragments,
            visitedFragments
          )
          if (fragmentDepth > maxDepth) {
            maxDepth = fragmentDepth
          }
        }
        visitedFragments.delete(fragName)
      }
    }
  }

  return maxDepth
}

function resolvePaginationMultiplier(
  arg: ArgumentNode,
  variableValues?: Record<string, unknown>
): number {
  if (
    arg.name.value !== 'limit' &&
    arg.name.value !== 'perPage' &&
    arg.name.value !== 'first'
  ) {
    return 1
  }

  let val: number | undefined
  if (arg.value.kind === Kind.INT) {
    val = Number.parseInt(arg.value.value ?? '', 10)
  } else if (arg.value.kind === Kind.VARIABLE && variableValues && arg.value.name) {
    // Variable-coerced pagination: use the runtime value so perPage: $perPage
    // cannot bypass the complexity penalty.
    const raw = variableValues[arg.value.name.value]
    const coerced = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
    if (Number.isFinite(coerced)) {
      val = Math.trunc(coerced)
    }
  }

  if (val !== undefined && Number.isFinite(val) && val > 1) {
    // Add a proportional complexity penalty capped at 10
    return Math.min(10, val)
  }
  return 1
}

function calculateComplexity(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>(),
  variableValues?: Record<string, unknown>
): number {
  let complexity = 0

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      // Introspection/meta fields (__schema, __type, __typename) are counted:
      // skipping them let unbounded introspection queries bypass the guard.
      // Depth still exempts them (introspection resolves from the in-memory
      // schema, not D1) and anonymous introspection is auth-gated upstream.
      let multiplier = 1
      if (selection.arguments) {
        for (const arg of selection.arguments) {
          multiplier = Math.max(multiplier, resolvePaginationMultiplier(arg, variableValues))
        }
      }

      complexity += 1 * multiplier

      if (selection.selectionSet) {
        complexity += calculateComplexity(
          selection.selectionSet,
          fragments,
          visitedFragments,
          variableValues
        )
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      complexity += calculateComplexity(selection.selectionSet, fragments, visitedFragments, variableValues)
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = selection.name.value
      if (!visitedFragments.has(fragName)) {
        visitedFragments.add(fragName)
        const fragment = fragments.get(fragName)
        if (fragment) {
          complexity += calculateComplexity(fragment.selectionSet, fragments, visitedFragments, variableValues)
        }
        visitedFragments.delete(fragName)
      }
    }
  }

  return complexity
}
