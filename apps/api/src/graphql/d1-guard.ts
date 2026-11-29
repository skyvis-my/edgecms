import {
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
} from 'graphql'

export interface D1GuardOptions {
  maxDepth?: number
  maxComplexity?: number
}

export interface GuardValidationResult {
  valid: boolean
  depth: number
  complexity: number
  error?: string
}

const DEFAULT_MAX_DEPTH = 3
const DEFAULT_MAX_COMPLEXITY = 50

const ROW_LIMIT_ARGUMENT_NAMES = new Set(['limit', 'perPage', 'first'])

export function validateD1Guards(
  document: DocumentNode,
  options: D1GuardOptions = {}
): GuardValidationResult {
  const maxDepthAllowed = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxComplexityAllowed = options.maxComplexity ?? DEFAULT_MAX_COMPLEXITY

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

    const opComplexity = calculateComplexity(op.selectionSet, fragments)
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

function isIntrospectionField(field: FieldNode): boolean {
  return field.name.value.startsWith('__')
}

function calculateDepth(
  selectionSet: SelectionSetNode,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>()
): number {
  let maxDepth = currentDepth

  for (const selection of selectionSet.selections) {
    const selectionDepth = depthOfSelection(selection, currentDepth, fragments, visitedFragments)
    if (selectionDepth > maxDepth) {
      maxDepth = selectionDepth
    }
  }

  return maxDepth
}

function depthOfSelection(
  selection: SelectionNode,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>
): number {
  if (selection.kind === Kind.FIELD) {
    if (isIntrospectionField(selection) || !selection.selectionSet) {
      return currentDepth
    }
    return calculateDepth(selection.selectionSet, currentDepth + 1, fragments, visitedFragments)
  }

  if (selection.kind === Kind.INLINE_FRAGMENT) {
    return calculateDepth(selection.selectionSet, currentDepth, fragments, visitedFragments)
  }

  if (selection.kind === Kind.FRAGMENT_SPREAD) {
    return depthOfFragmentSpread(selection.name.value, currentDepth, fragments, visitedFragments)
  }

  return currentDepth
}

function depthOfFragmentSpread(
  fragName: string,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>
): number {
  if (visitedFragments.has(fragName)) {
    return currentDepth
  }

  visitedFragments.add(fragName)
  const fragment = fragments.get(fragName)
  const spreadDepth = fragment
    ? calculateDepth(fragment.selectionSet, currentDepth, fragments, visitedFragments)
    : currentDepth
  visitedFragments.delete(fragName)

  return spreadDepth
}

function calculateComplexity(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>()
): number {
  let complexity = 0

  for (const selection of selectionSet.selections) {
    complexity += complexityOfSelection(selection, fragments, visitedFragments)
  }

  return complexity
}

function complexityOfSelection(
  selection: SelectionNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>
): number {
  if (selection.kind === Kind.FIELD) {
    if (isIntrospectionField(selection)) {
      return 0
    }

    let complexity = fieldMultiplier(selection)

    if (selection.selectionSet) {
      complexity += calculateComplexity(selection.selectionSet, fragments, visitedFragments)
    }

    return complexity
  }

  if (selection.kind === Kind.INLINE_FRAGMENT) {
    return calculateComplexity(selection.selectionSet, fragments, visitedFragments)
  }

  if (selection.kind === Kind.FRAGMENT_SPREAD) {
    return complexityOfFragmentSpread(selection.name.value, fragments, visitedFragments)
  }

  return 0
}

function complexityOfFragmentSpread(
  fragName: string,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>
): number {
  if (visitedFragments.has(fragName)) {
    return 0
  }

  visitedFragments.add(fragName)
  const fragment = fragments.get(fragName)
  const spreadComplexity = fragment
    ? calculateComplexity(fragment.selectionSet, fragments, visitedFragments)
    : 0
  visitedFragments.delete(fragName)

  return spreadComplexity
}

function fieldMultiplier(field: FieldNode): number {
  let multiplier = 1

  if (!field.arguments) {
    return multiplier
  }

  for (const arg of field.arguments) {
    const limit = rowLimitArgumentValue(arg)
    if (limit !== undefined && limit > 1) {
      multiplier = Math.min(10, limit)
    }
  }

  return multiplier
}

function rowLimitArgumentValue(arg: ArgumentNode): number | undefined {
  if (!ROW_LIMIT_ARGUMENT_NAMES.has(arg.name.value) || arg.value.kind !== Kind.INT) {
    return undefined
  }

  return Number.parseInt(arg.value.value, 10)
}
