# Admin dashboard review · 13 December 2026

The review covered the main, public and hosted admin home screens. The initial twelve Muse Ember assignments across Cursor, Muse and OpenCode covered inspection, implementation and rechecks. Public and hosted issue lists were empty. The main remote could not be resolved. Severity below reflects observed dashboard behavior.

## Findings and fixes

- **P1 · Misleading readiness.** Five healthy checks could hide a missing resource. A failed probe could look like six incidents. Main and public now separate failed requests from individual failures, suppress stale all-clear states, and offer refresh. The two-minute freshness threshold allows two polling intervals. Readiness is a dashboard heuristic and cannot qualify a release.
- **P1 · Access and totals.** Hosted dashboard summaries now include an additive `allTenants` flag from the existing resolved scope. An unscoped super-admin receives aggregate content and webhook counts. Media still covers the global partition. A tenant response cannot claim aggregate scope. A 403 clears cached totals even without an application error code. No role or query predicate changed.
- **P2 · Wrong destination.** Global webhook navigation required an active workspace. The hosted dashboard now offers per-workspace inspection before linking to that workspace’s webhooks. Selecting a row moves focus to the scope selector. Public summary requests use the same tenant slug as the cache key.
- **P2 · Mobile layout.** Main measured 779 pixels of content at a 375-pixel viewport. Main and public now stack service fields on small screens. All editions passed the content-width checks at 320 and 375 pixels.
- **P3 · Legibility.** The three existing font preferences now resolve to CSS font families. The dashboard uses clearer status colors and numeric typography. Missing workspace media no longer appears as zero. Hosted readership bars have zero height for zero reads.
- **P1 · Workspace permissions.** Hosted tenant summaries include action hints from the request’s effective permissions. Destination endpoints still enforce authorization. The dashboard suppresses write and webhook shortcuts when permission information is missing. Global sidebar navigation in public follows the admin route guard.
- **P1 · Scope on reload.** A hosted workspace link could briefly show cached global totals. The dashboard waits for workspace resolution before displaying metrics. The selection survives reload and Back. Hovering over a workspace link keeps the current tenant unchanged.
- **P2 · Returning to work.** Hosted entry routes enter actor-specific workspace history immediately. The dashboard only links to canonical existing-entry paths and omits search strings and fragments. The collection type filter now matches the toolbar’s string values in all editions.
- **P2 · Next steps.** Main and public recommendations lead to service checks, delivery details, workspace review or retry. The empty fleet offers tenant creation to authorized administrators. A media total names its storage scope. Hosted “Marked published” reflects status. Public availability is checked separately for the selected collection.
- **P2 · Tenant status.** Main and public exclude intentional suspensions from incident counts. Public also excludes disabled tenants and flags workspaces pending activation. When any user count is missing, the dashboard withholds the total.

## Verification

Use `bun test --isolate ./src/features/dashboard` from each admin workspace. The targeted suites cover readiness, scope, stale data, navigation and permissions. The hosted API command was `bun test --isolate ./src/tests/auth/fast-path-zero-d1.test.ts ./src/tests/system ./src/tests/auth/authorization.test.ts` from the API workspace (48 passed). The tests cover conditional grants and verify that computing hints for built-in roles on the bearer fast path adds no database reads. The later focused fast-path run passed all nine cases.

Use `bunx playwright test e2e/comprehensive-e2e.spec.ts -g 'dashboard refreshes'` in main and public. In hosted use `bunx playwright test e2e/a11y-axe.spec.ts -g 'dashboard distinguishes'`. Browser checks used installed Chrome via PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.

Hosted verification used an isolated local Worker and seeded D1. The webhook list returned 403 for a member and an editor, and 200 for a manager and a custom webhook manager. Only the latter two saw the link. Only the editor and manager saw collection creation. Hover, navigation and Back passed at both the root and `/cloud/`. The persisted Playwright smoke test passed sign-in, publication, public read and media upload. On the small seed, SQLite’s query plan for the tenant stats query used the collections tenant index and the entries collection/status covering index. This verifies the access path only.

All three repositories passed `bun run check:all` with lint warnings. These counts cover the admin and API suites within the gates.

| Edition | Admin | API |
| --- | ---: | ---: |
| Main | 1,163 | 3,985 |
| Public | 908 | 2,685 |
| Hosted | 1,440 | 3,784 |

All three gates were rerun sequentially after the changes. Production builds, full admin suites and Playwright checks passed. The hosted browser run passed 43 cases. At viewport widths of 1,440, 1,280, 785 and 320 pixels the service table used 670, 568, 437 and 236 pixels respectively in both editions. Each fit its container without horizontal scrolling. Originally the table required at least 774 pixels on desktop. The status card now shows one readable label, and the service binding is grouped with the service name. Axe found an empty-history contrast failure on both installations. After correction, the automated WCAG checks reported zero violations across the three local dashboards in both themes at 320 and 1,440 pixels. These checks used representative fixture data and did not include a screen reader.

No deployment was performed. This review covers dashboard workflows. It does not certify unrelated routes, release pipelines or deployed permissions.

## Follow-up review

Five more Muse Ember assignments across Cursor, Muse and OpenCode checked document destinations, cached results, hosted permissions, bootstrap recovery and onboarding. The following changes have focused tests.

- Main and public withdraw failed sources after a refresh and reject malformed summary counts. An unavailable result cannot clear an incident. All editions treat clock differences over two minutes as stale.
- Public and hosted bootstrap errors now return HTTP 503. All editions keep sign-in reachable when the probe fails. Hosted signup starts with an unchecked agreement and validates it before sending the request.
- Set `VITE_TERMS_URL` and `VITE_PRIVACY_URL` to approved public HTTPS documents before building each admin SPA. A missing or invalid value leaves the document name as text with guidance to contact the operator. The hosted website draft documents are excluded. Review and align document versions with the acceptance records before publishing.
- On hosted Home, users without workspaces can explicitly request setup through the existing onboarding endpoint. No name or slug is supplied, so a retry can return an existing membership. The local Worker returned 201 and the workspace opened successfully after a reload with only one POST.
- Hosted managers with editing rights retain content tasks. Publish guidance directs authors to a draft, and public verification uses the first workspace locale. Hosted viewers no longer initiate global plugin, quota, dashboard or sync requests. Local Chrome verified workspace sync starts under its tenant path and stops on return to Home.
- Browser checks covered both unconfigured and fixture HTTPS destinations on all six auth pages, explicit signup acceptance, and the fallback sign-in controls at 320 pixels under HTTP 503. No customer documents were published or accepted.

## Hosted workspace access and next steps

Four additional Muse Ember assignments covered collections, entries, schedules and approvals, and media. The parent integrated the shell and API and verified role transitions. This brings the review to 21 assignments across three providers.

- The hosted shell reads `GET /api/tenants/:tenantSlug/me/actions` with the current user's credentials. This private, uncached response contains the caller and workspace identifiers plus the allowed actions. The endpoint reuses authorization decisions and checks membership, tenant state and MFA. The server continues to authorize destination requests separately. Deploy the API alongside or before the admin build. An older API without this endpoint leaves the workspace at a retry screen.
- Permission queries use actor and workspace keys. Responses with the wrong actor or slug are rejected. When a selected workspace ID is available, it must match too. The tests cover reassigned slugs, suspended tenants, non-members, custom roles, scoped grants and cookie and bearer credentials. A temporary refresh failure leaves the editor mounted with a warning. A denial removes access.
- A user without global summary access whose sole workspace is active opens it on arrival. The user can still return to the list. Summary retrieval time appears next to the heading. Entry history keeps the original link and can display the saved slug. It omits draft titles, body text, URL parameters and fragments.
- Plain admins load their memberships directly. Only an effective super-admin is offered fleet management. A user allowed to read specific resources but denied a workspace summary can still reach the permitted resources. Members get a readable entry detail view. Write controls in collections, entries, publishing, approvals and media follow their respective grants.

Local Chrome against the isolated Worker verified automatic workspace selection, returning to the list, entering collections and expanding Settings for all four users. The table records visible shortcuts.

| Workspace role | Create collection | Webhooks | Users |
| --- | --- | --- | --- |
| Member | No | No | No |
| Editor | Yes | No | No |
| Manager | Yes | Yes | Yes |
| Member with custom webhook management | No | Yes | No |

Run `bunx playwright test e2e/a11y-axe.spec.ts e2e/comprehensive-e2e.spec.ts --workers=1` from the hosted admin workspace for the mocked browser checks. The read-only scenario verifies localized content at 320 pixels and the desktop sidebar after navigation. All checks use local data. No release was performed.


## Keyboard navigation and recovery

Six further Muse Ember assignments across Cursor, Muse and OpenCode brought the total to 27. Three audits examined shortcuts, refresh failures and workspace changes. The other three addressed service status, workspace selection and read permissions.

- **P1 · Keyboard destinations.** From Home, Ctrl+K or Command+K could open an invalid tenant edit page. The palette now uses the active route and the same navigation groups as the sidebar. Workspace search matches names and slugs before limiting results. Hosted inspection on Home stays separate from entering the workspace. The switcher labels this distinction and explains unavailable choices.
- **P1 · Permission recovery.** A hosted editor could regain stale controls when an outage followed an access denial. A denial or invalid permission response now replaces cached grants. Tests cover success, a temporary outage, denial, then another outage. A valid read grant permits media browsing without exposing upload.
- **P2 · Recovery.** Dashboard workspace lists poll every minute. Main and public retain keyboard focus after Refresh or Retry. Stale green service rows become unknown. Hosted Refresh includes active readership, collection and permission queries. A failed workspace bookmark offers a return to the overview. On browsers with composite abort signals, the affected hosted requests have a 15-second deadline.
- **P3 · Feedback.** Hosted users can repeat public-read verification. A failed recheck clears earlier success. If clipboard and browser copying both fail, the endpoint remains available for manual selection.

Run `bun test --isolate src/components/search.test.tsx src/features/ai/command-palette.test.tsx src/features/dashboard` in each admin directory. These focused suites passed 58 main, 44 public and 79 hosted tests. The main and public full gates preceded the final keyboard hint adjustment. Both production builds and the focused suites include that adjustment. The Chrome scenario `keyboard search` selects a workspace from Home and opens its media page. The main and public `dashboard refreshes` scenario checks keyboard focus after recovery.

## Dashboard cache and rendering

Home still checks the session before rendering. Optional bearer-token prefetch now runs in the background on Home. A response arriving after sign-out or a workspace switch cannot repopulate the retired token cache.

- Same-tab workspace navigation reuses successful, idle summaries and workspace lists for up to 60 seconds and worker health for 30 seconds. A summary key includes the actor and scope. The global list in main and public is specific to the current login. Switching identity or signing out clears private results. Drafts, errors, denials, invalidated queries, in-flight requests and mutations are excluded from reuse across workspace changes.
- Successful content, asset, collection, webhook and related admin writes invalidate the affected class of summaries. Inactive dashboards wait until their next visit to fetch. The existing 60-second server KV cache in main and public can still delay a fresh count. The hosted API reads its summary directly.
- Fleet links in main and public now use router navigation, preserving the in-memory cache. A hard reload starts a new cache. No dashboard payloads are stored in local storage or shared HTTP caches.
- Run the Playwright scenario `warm Home` to exercise a workspace visit followed by Back. It blocks any further summary read on return. Main and public also check the workspace list request count. Local browser checks use fixtures and do not measure live network performance.

The cache follow-up passed 1,168 main, 913 public and 1,444 hosted admin tests, all three production builds and eight focused Chrome tests. Admin lint completed with warnings. In local Chrome, three Back navigations per production build took 14–25 ms from the history event to the frame after totals were visible in the DOM. Each edition made a single request per source across initial load and three visits for summary, workspace list and health. This small sample describes warm navigation only.
