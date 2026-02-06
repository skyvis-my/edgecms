---
agent: Agent_Backend_Features
task_id: "4.1"
status: Success
failure_point: null
delegation: false
important_findings: true
compatibility_issues: false
---

## Summary

Implemented locale-aware field storage, retrieval, and filtering. Collections validate locale configuration, entries validate and store localized fields as `{ locale: value }` objects, and GET endpoints support `?locale=xx` to flatten responses.

## Details

- Collections service validates defaultLocale/supportedLocales on create/update
- Entries service validates localizable fields are objects with valid locale keys
- `flattenLocaleFields()` and `validateLocalizedFields()` helpers added to entries service
- GET entries endpoints accept `?locale=xx` query param; falls back to defaultLocale, then null
- Mixed fields supported: localizable fields as `{ en: "value" }`, non-localizable as plain values
- Backward compatible: no locale param returns full locale map

## Output

- `apps/api/src/shared/schemas/locale.ts` — Created (ArkType locale schemas)
- `apps/api/src/shared/schemas/index.ts` — Modified (barrel export)
- `apps/api/src/collections/collections.service.ts` — Modified (locale validation)
- `apps/api/src/entries/entries.service.ts` — Modified (localized storage, validation, flattening)
- `apps/api/src/entries/entries.controller.ts` — Modified (locale query param)

## Validation

| Check | Result |
|-------|--------|
| `bun run typecheck` | Passed |
| `bun run lint` | Passed |

## Issues

None.

## Important Findings

1. Collection definitions cached per request when flattening multiple entries in list endpoints.
2. Slug derivation updated to handle localized title/name fields (extracts from default locale).
