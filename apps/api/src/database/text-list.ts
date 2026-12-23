import { inArray, sql, type Column } from 'drizzle-orm'

// D1 permits 100 binds per statement. Keep small IN lists simple and bind
// large lists as one JSON value so a mutation remains a single statement.
export function inTextList(column: Column, values: string[], inlineLimit = 97) {
  return values.length <= inlineLimit
    ? inArray(column, values)
    : sql`${column} in (select value from json_each(${JSON.stringify(values)}))`
}
