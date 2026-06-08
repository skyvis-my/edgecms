# create-edgecms-app

Private workspace CLI for generating an EdgeCMS starter app from the local template.

```bash
bun packages/create-app/src/index.ts my-edgecms-app
```

## Usage

```bash
create-edgecms-app <target-dir> [--template starter] [--force]
```

- `--template starter` is the only supported template.
- Existing non-empty target directories are refused unless `--force` is passed.
- Generated projects validate without Cloudflare credentials.
- Generated projects include `bun run validate` for typecheck plus smoke proof.

This package is private and not published to npm yet. Treat the command above as
local workspace proof, not an external install path.
