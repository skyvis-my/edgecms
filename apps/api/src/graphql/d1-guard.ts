import {
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
  type ValueNode,
} from 'graphql'

export interface D1GuardOptions {
  maxDepth?: number
  maxComplexity?: number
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

// R33 P2 (#19): traversal visit budget — fragment re-expansion is exponential
// in document size; abort past this many node visits (legit guards use <1k).
const MAX_TRAVERSAL_NODES = 10000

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

  // R34 P2-12: ONE traversal budget across all operations — a fresh budget
  // per operation let multi-operation documents multiply the work bound.
  const sharedBudget = { nodes: 0 }
  for (const op of operations) {
    // R33 P2 (#18): variable-definition defaults count toward pagination
    // multipliers (runtime values win) — `$n:Int=100` must not read as 1.
    const effectiveVariableValues: Record<string, unknown> = {}
    for (const varDef of op.variableDefinitions ?? []) {
      if (varDef.defaultValue) {
        const literal = literalValue(varDef.defaultValue)
        if (literal !== undefined) {
          effectiveVariableValues[varDef.variable.name.value] = literal
        }
      }
    }
    Object.assign(effectiveVariableValues, options.variableValues ?? {})

    const depth = calculateDepth(op.selectionSet, 1, fragments, new Set(), sharedBudget)
    if (depth > overallMaxDepth) {
      overallMaxDepth = depth
    }

    const opComplexity = calculateComplexity(
      op.selectionSet,
      fragments,
      new Set(),
      effectiveVariableValues,
      sharedBudget
    )
    totalComplexity += opComplexity
  }

  // R34 P3 (N2): traversal-budget aborts return Infinity — report a finite
  // sentinel instead of leaking Infinity into verdicts/error text.
  const reportedDepth = Math.min(overallMaxDepth, MAX_TRAVERSAL_NODES + 1)
  const reportedComplexity = Math.min(totalComplexity, MAX_TRAVERSAL_NODES + 1)
  if (overallMaxDepth > maxDepthAllowed) {
    return {
      valid: false,
      depth: reportedDepth,
      complexity: reportedComplexity,
      error: `Query depth of ${reportedDepth} exceeds the maximum depth limit of ${maxDepthAllowed}.`,
    }
  }

  if (totalComplexity > maxComplexityAllowed) {
    return {
      valid: false,
      depth: reportedDepth,
      complexity: reportedComplexity,
      error: `Query complexity of ${reportedComplexity} exceeds the maximum complexity limit of ${maxComplexityAllowed}.`,
    }
  }

  return {
    valid: true,
    depth: reportedDepth,
    complexity: reportedComplexity,
  }
}

// R33 P2 (#18): literal value of a variable default (const context — no
// variable references possible); pagination defaults must count.
function literalValue(node: ValueNode): unknown {
  switch (node.kind) {
    case Kind.INT:
      return Number.parseInt(node.value, 10)
    case Kind.FLOAT:
      return Number.parseFloat(node.value)
    case Kind.STRING:
    case Kind.ENUM:
      return node.value
    case Kind.BOOLEAN:
      return node.value
    case Kind.NULL:
      return null
    case Kind.LIST:
      return node.values.map(literalValue)
    case Kind.OBJECT: {
      const out: Record<string, unknown> = {}
      for (const field of node.fields) out[field.name.value] = literalValue(field.value)
      return out
    }
    default:
      return undefined
  }
}

function isIntrospectionField(field: FieldNode): boolean {
  return field.name.value.startsWith('__')
}

function calculateDepth(
  selectionSet: SelectionSetNode,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>(),
  budget: { nodes: number } = { nodes: 0 }
): number {
  let maxDepth = currentDepth

  for (const selection of selectionSet.selections) {
    if (++budget.nodes > MAX_TRAVERSAL_NODES) return Number.POSITIVE_INFINITY
    const selectionDepth = depthOfSelection(selection, currentDepth, fragments, visitedFragments, budget)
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
  visitedFragments: Set<string>,
  budget: { nodes: number }
): number {
  if (selection.kind === Kind.FIELD) {
    if (isIntrospectionField(selection) || !selection.selectionSet) {
      return currentDepth
    }
    return calculateDepth(selection.selectionSet, currentDepth + 1, fragments, visitedFragments, budget)
  }

  if (selection.kind === Kind.INLINE_FRAGMENT) {
    return calculateDepth(selection.selectionSet, currentDepth, fragments, visitedFragments, budget)
  }

  if (selection.kind === Kind.FRAGMENT_SPREAD) {
    return depthOfFragmentSpread(selection.name.value, currentDepth, fragments, visitedFragments, budget)
  }

  return currentDepth
}

function depthOfFragmentSpread(
  fragName: string,
  currentDepth: number,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
  budget: { nodes: number }
): number {
  if (visitedFragments.has(fragName)) {
    return currentDepth
  }

  visitedFragments.add(fragName)
  const fragment = fragments.get(fragName)
  const spreadDepth = fragment
    ? calculateDepth(fragment.selectionSet, currentDepth, fragments, visitedFragments, budget)
    : currentDepth
  visitedFragments.delete(fragName)

  return spreadDepth
}

function calculateComplexity(
  selectionSet: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments = new Set<string>(),
  variableValues?: Record<string, unknown>,
  budget: { nodes: number } = { nodes: 0 }
): number {
  let complexity = 0

  for (const selection of selectionSet.selections) {
    if (++budget.nodes > MAX_TRAVERSAL_NODES) return Number.POSITIVE_INFINITY
    complexity += complexityOfSelection(selection, fragments, visitedFragments, variableValues, budget)
  }

  return complexity
}

function complexityOfSelection(
  selection: SelectionNode,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
  variableValues?: Record<string, unknown>,
  budget: { nodes: number } = { nodes: 0 }
): number {
  if (selection.kind === Kind.FIELD) {
    // R35 P3-BW: introspection fields count like any field (MAIN parity) —
      // returning 0 made __schema/__type subtrees free under the cap.
    let complexity = fieldMultiplier(selection, variableValues)

    if (selection.selectionSet) {
      complexity += calculateComplexity(selection.selectionSet, fragments, visitedFragments, variableValues, budget)
    }

    return complexity
  }

  if (selection.kind === Kind.INLINE_FRAGMENT) {
    return calculateComplexity(selection.selectionSet, fragments, visitedFragments, variableValues, budget)
  }

  if (selection.kind === Kind.FRAGMENT_SPREAD) {
    return complexityOfFragmentSpread(selection.name.value, fragments, visitedFragments, variableValues, budget)
  }

  return 0
}

function complexityOfFragmentSpread(
  fragName: string,
  fragments: Map<string, FragmentDefinitionNode>,
  visitedFragments: Set<string>,
  variableValues?: Record<string, unknown>,
  budget: { nodes: number } = { nodes: 0 }
): number {
  if (visitedFragments.has(fragName)) {
    return 0
  }

  visitedFragments.add(fragName)
  const fragment = fragments.get(fragName)
  const spreadComplexity = fragment
    ? calculateComplexity(fragment.selectionSet, fragments, visitedFragments, variableValues, budget)
    : 0
  visitedFragments.delete(fragName)

  return spreadComplexity
}

function fieldMultiplier(field: FieldNode, variableValues?: Record<string, unknown>): number {
  let multiplier = 1

  if (!field.arguments) {
    return multiplier
  }

  for (const arg of field.arguments) {
    const limit = rowLimitArgumentValue(arg, variableValues)
    if (limit !== undefined && limit > 1) {
      multiplier = Math.min(10, limit)
    }
  }

  return multiplier
}

function rowLimitArgumentValue(
  arg: ArgumentNode,
  variableValues?: Record<string, unknown>
): number | undefined {
  if (!ROW_LIMIT_ARGUMENT_NAMES.has(arg.name.value)) {
    return undefined
  }
  if (arg.value.kind === Kind.INT) {
    return Number.parseInt(arg.value.value, 10)
  }
  // R31 P2 (Pub-F3): resolve $variable pagination from runtime values
  // (MAIN parity) — literal-only counting let 50 x $n=100 sail through.
  if (arg.value.kind === Kind.VARIABLE && variableValues && arg.value.name) {
    const raw = variableValues[arg.value.name.value]
    const coerced = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
    return Number.isFinite(coerced) ? Math.trunc(coerced) : undefined
  }
  return undefined
}
