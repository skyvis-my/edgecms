# SonicJS Differentiator Tranche Adversarial Hypotheses

## H1: Generated collection config is syntactically invalid

- Priority: High
- Trigger: collection or field names contain spaces, punctuation, or nested option data.
- Expected wrong behavior: admin shows an export action, but copied TypeScript cannot be pasted into starter/plugin code.
- Invariant that must hold: exported config is deterministic, valid TypeScript object text, and preserves field options.
- Test seam: pure `generateCollectionConfigExport` unit test.
- Decision: tested. Added serializer tests covering relation options, array item fields, stable identifier generation, and deterministic output.

## H2: Generated starter proof overclaims npm publish status

- Priority: High
- Trigger: docs or package metadata imply `npm create edgecms-app` works before publish approval.
- Expected wrong behavior: adopter follows public docs and fails at first command.
- Invariant that must hold: docs distinguish local workspace proof from manual npm release.
- Test seam: create-app package test plus docs grep for publish overclaims.
- Decision: tested and fixed. `npm pack --dry-run` initially omitted templates and included tests; package now runs `prepack`, bundles starter templates, and uses package `files`.

## H3: Public plugin route parity weakens tenant isolation

- Priority: High
- Trigger: matching SonicJS public plugin routes without a reviewed EdgeCMS namespace/auth model.
- Expected wrong behavior: plugin route can process requests outside tenant constraints.
- Invariant that must hold: this tranche must not add public plugin routes.
- Test seam: git diff review for `apps/api/src/public` and plugin route registration changes.
- Decision: deferred by scope; keep as release gate for future plugin route tranche.

## H4: Export UI hides create/edit state changes

- Priority: Medium
- Trigger: export text reads initial collection props instead of current unsaved form values.
- Expected wrong behavior: user edits fields, exports stale config, then rebuilds old schema.
- Invariant that must hold: export reads current form state.
- Test seam: collection form component test after field editing.
- Decision: tested. Component test changes collection name, clicks Copy Config, and asserts copied text uses current form state plus locale metadata.
