# `@edgecms/schemas`

Shared TypeBox schemas and content contracts for EdgeCMS (collections, commands, public delivery, editorial workflow).

Ships TypeScript source under `src/` (Bun / TypeScript consumers). Tests under `src/__tests__` are excluded from the npm tarball.

```bash
bun add @edgecms/schemas
```

```ts
import { FIELD_TYPES } from '@edgecms/schemas'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
```

## Authoring

Use `@edgecms/schemas/editor` for browser code. It exposes field grouping, title and body detection,
entry labels and search, localized values, and array conversion without loading the TypeBox compiler.
Both admin editions consume this entry point. Run `bun run test:schemas` from the repository root
to check the shared behavior.

## Scripts

```sh
bun run --filter @edgecms/schemas check
```
