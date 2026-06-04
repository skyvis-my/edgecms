# T010 Pilot CMS Core Scope Receipt

Date: 2026-06-03

Result: scoped

Owner decisions recorded:

- Launch audience: pilot customer.
- Release scope: CMS core only.
- AI/import suggestions: post-launch, while preserving agent-native product direction.
- Cloudflare account: `4d2ebaa1400c22bbc9d6ac132a982ace`.
- Staging smoke execution: agent-run, staging only.

CMS-core RC includes:

- Auth/session and tenant routing.
- Collections and entries.
- Draft/edit/publish/public read.
- Media upload/read.
- Users/settings required for pilot operations.
- Release infrastructure needed to deploy the above safely.

Explicitly excluded from the pilot RC:

- AI import review UI.
- AI import suggestion schema, repository, service, and migration.
- Agent workflow expansion beyond preserving safe disabled/post-launch behavior.
- Plugin expansion, webhook diagnostics polish, and sync conflict UX polish unless they block CMS core.

Current release gate:

- `bun run check:release` returns `Release readiness: GO`.
- Current worktree is not RC-clean because CMS-core, release-infra, and AI/post-launch changes are mixed.

Next required actions:

1. Classify dirty files into CMS-core RC vs post-launch AI.
2. Isolate or defer AI/post-launch changes before freezing the RC.
3. Run local gates on the isolated RC.
4. Run staging smoke only after staging readiness is proven.
