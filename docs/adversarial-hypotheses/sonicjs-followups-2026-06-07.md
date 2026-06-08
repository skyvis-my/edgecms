# SonicJS Follow-ups Adversarial Hypotheses

Owner: Skeptic
Date: 2026-06-07
Plan: `docs/plans/2026-06-07-sonicjs-followups-implementation-plan.md`

Prompt: How might the CLI, public plugin route namespace, or publishable SDK break in production while happy-path tests still pass?

## Selected For TDD

### H1: Packed SDK artifact lies about exports

- Hypothesis: `@edgecms/plugin-sdk` builds in workspace but the package artifact omits `dist/index.d.ts`, points `exports` at missing files, or exposes source-only paths.
- Trigger: `npm pack --dry-run` or external project import from the packed package.
- Expected wrong behavior: downstream plugin authors install the SDK and get module resolution or missing type declaration failures.
- Invariant: packed package contains the files referenced by `package.json` `exports`, `types`, and `files`; `dist` import works outside API runtime.
- Test seam: package build plus pack artifact inspection and `bun -e "await import('./packages/plugin-sdk/dist/index.js')"`.
- Priority: High.
- Decision: Selected for TDD in Slice 1 because packaging bugs pass local TS-source imports but fail users immediately.

### H2: SDK imports API runtime or Cloudflare-only modules

- Hypothesis: SDK helpers accidentally import from `apps/api` or Worker-bound modules while refactoring shared plugin types.
- Trigger: external package import in a plain Bun/Node context with no Cloudflare bindings.
- Expected wrong behavior: SDK installation requires API internals, Cloudflare globals, or transitive runtime deps that plugin authors do not have.
- Invariant: SDK package stays dependency-light/type-helper-only and must not import `apps/api`, Worker bindings, D1, R2, KV, or Elysia app runtime.
- Test seam: static import scan over `packages/plugin-sdk/src` and dist import in plain runtime.
- Priority: High.
- Decision: Selected for TDD in Slice 1 because it protects publishability and prevents hidden runtime coupling.

### H3: Public plugin route escapes safe namespace

- Hypothesis: trusted plugin route registration accepts a public route outside `/api/public/plugins/:pluginName/*` or permits a plugin to register under another plugin name.
- Trigger: malicious or misconfigured trusted catalog route factory returns `/api/public/articles`, `/api/public/plugins/other-plugin/submit`, or non-namespaced public paths.
- Expected wrong behavior: plugin route collides with content delivery routes, shadows another plugin, or exposes unintended public endpoints.
- Invariant: every public plugin route must be under its own explicit namespace, and normal public content routes must remain authoritative.
- Test seam: plugin-loader route safety tests using valid own namespace, wrong plugin namespace, and public content collision fixtures.
- Priority: High.
- Decision: Selected for TDD in Slice 2 because namespace mistakes can weaken public API contracts before Form Capture lands.

### H4: Tenant-scoped public plugin route bypasses tenant context

- Hypothesis: public plugin routes mount globally or run before tenant middleware when accessed through `/api/tenants/:tenantSlug/api/public/plugins/:pluginName/*`.
- Trigger: request to tenant-scoped public plugin route with tenant A slug while route handler reads shared/global state or no tenant context.
- Expected wrong behavior: plugin can read, validate, or write data outside resolved tenant, causing cross-tenant leakage.
- Invariant: tenant-scoped public plugin routes must run only after tenant resolution and must not access tenant data without resolved tenant context.
- Test seam: tenant-scoped plugin route fixture that returns observed tenant context or rejects when context is absent.
- Priority: High.
- Decision: Selected for TDD in Slice 2 because tenant isolation is release-blocking for public routes.

### H5: Form Capture accepts unsafe or malformed payloads

- Hypothesis: Form Capture readiness fixture proves route availability but does not reject malformed, oversized, missing, or unexpected payload fields.
- Trigger: POST `/api/public/plugins/form-capture/submit` with invalid JSON shape, missing required fields, extra nested data, or content type mismatch.
- Expected wrong behavior: invalid submission reaches plugin handler as trusted input or creates ambiguous behavior for future persistence.
- Invariant: Form Capture public endpoint must validate payload shape at boundary and reject invalid input with a non-2xx response before any side effect.
- Test seam: Form Capture fixture test for invalid payload rejection and namespace-only availability.
- Priority: High.
- Decision: Selected for TDD in Slice 3 because payload validation is the first public write-like boundary even before persistence.

### H6: CLI overwrites user files by default

- Hypothesis: `create-edgecms-app` generation copies starter files into an existing non-empty target directory without explicit force.
- Trigger: CLI run against a target dir containing a user file or existing package.
- Expected wrong behavior: user files are overwritten or mixed with generated app files.
- Invariant: CLI must refuse non-empty target dirs unless `--force` is passed; refusal must leave existing files unchanged.
- Test seam: temp dir CLI test with sentinel file before generate command.
- Priority: High.
- Decision: Selected for TDD in Slice 4 because data loss is high impact and easy to test.

### H7: Generated starter requires Cloudflare credentials for local validation

- Hypothesis: starter validation, import check, or docs path requires `wrangler login`, real account IDs, D1/R2 IDs, or secrets.
- Trigger: clean generated fixture runs documented non-network validation on machine with no Cloudflare credentials.
- Expected wrong behavior: first-run validation fails before user can inspect app or SDK integration.
- Invariant: generated fixture must pass minimum local validation without Cloudflare credentials; deploy-only steps must be explicit and separate.
- Test seam: adoption proof script with Cloudflare env vars unset and no credential-dependent commands.
- Priority: High.
- Decision: Selected for TDD in Slice 5 because no-CF-credential validation is explicit completion criteria and protects onboarding.

## Deferred

### D1: CLI docs drift from generated scripts

- Hypothesis: generated README or public quickstart names scripts that do not exist in generated `package.json`.
- Trigger: user follows generated README after CLI generation.
- Expected wrong behavior: documented commands fail even though generator test passed.
- Invariant: generated docs must reference scripts present in generated `package.json`.
- Test seam: fixture inspection script comparing README command snippets with generated scripts.
- Priority: Medium.
- Decision: Deferred until Slice 4/5 docs exist; run as integration check before completion because it depends on final generated README text.

### D2: Public plugin route factory throw aborts unrelated plugin load

- Hypothesis: one public route factory throws and prevents other trusted plugin routes from loading.
- Trigger: trusted catalog contains one throwing route factory and one valid plugin route.
- Expected wrong behavior: startup loses unrelated routes or plugin status metadata becomes inaccurate.
- Invariant: route factory failures must be isolated to that plugin route and surfaced in metadata/logging.
- Test seam: plugin-loader test with throwing route factory plus valid plugin.
- Priority: Medium.
- Decision: Deferred behind namespace and tenant tests; important resilience case, but less severe than route escape or tenant leakage.

### D3: Generated docs/scripts drift from root public docs

- Hypothesis: `docs/public/quickstart.md`, `templates/starter/README.md`, and generated README diverge on CLI name, package name, or validation command.
- Trigger: docs updated independently across slices.
- Expected wrong behavior: users see conflicting install/generate/validate instructions.
- Invariant: public docs, starter docs, and generated docs must name the same CLI/package/scripts.
- Test seam: docs reference check over changed docs and generated fixture metadata.
- Priority: Medium.
- Decision: Deferred until Slice 5 because final integration proof can compare all generated/public docs in one pass.

### D4: Form Capture route becomes available outside plugin namespace

- Hypothesis: Form Capture fixture registers both sample route and direct public route during docs/sample cleanup.
- Trigger: GET/POST direct public form path outside `/api/public/plugins/form-capture/*`.
- Expected wrong behavior: duplicate route bypasses plugin route safety rules.
- Invariant: Form Capture sample route must be available only through public plugin namespace.
- Test seam: route availability test for namespaced path and direct path refusal.
- Priority: Medium.
- Decision: Deferred only if H3 route namespace tests already reject non-namespaced routes generally; promote to High if Form Capture adds custom route wiring.

## Completion Blockers

- High blocker: H3 or H4 failing means public plugin route namespace cannot ship.
- High blocker: H5 failing means Form Capture readiness cannot ship as public POST boundary.
- High blocker: H6 failing means CLI cannot ship because default generation may destroy user files.
- High blocker: H1, H2, or H7 failing means publishable/adoptable package claims must be held until fixed.
