export function projectEntryDataWithSchema(
  rawRecord: Record<string, unknown> | null | undefined,
  fields: Array<{
    name: string
    renamedFrom?: string
    defaultValue?: unknown
  }>
): Record<string, unknown> {
  const projected = { ...rawRecord }
  for (const field of fields) {
    if (projected[field.name] !== undefined) continue
    if (field.renamedFrom && projected[field.renamedFrom] !== undefined) {
      projected[field.name] = projected[field.renamedFrom]
    } else if (field.defaultValue !== undefined) {
      projected[field.name] = structuredClone(field.defaultValue)
    }
  }
  return projected
}
