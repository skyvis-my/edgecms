# AGENTS

## Key Learnings

- Prefer central accessibility fixes first (for example `/components/ui/form.tsx`) so `aria-invalid`, `aria-describedby`, and live error announcements scale across forms instead of patching each screen repeatedly.
- For destructive actions, enforce one confirmation pattern across all trigger paths (keyboard shortcuts, bulk buttons, and context menus) to avoid accidental data loss.
- When adding route-change focus management, avoid hard dependency on router hooks in shared layout components so isolated tests and non-router renders continue to work.
- Replace hardcoded status colors with semantic tokens (`--destructive`, `--success`, `--warning`, `--info`) to keep light/dark themes consistent.
- For table UX, always separate loading vs empty states; do not render “No results” while data is still fetching.
- Use `focus-visible` for close/utility controls to avoid showing keyboard focus rings on mouse click.
- Add indexes for all hot-path foreign key lookups and tenant-scoped sync queries (e.g. `userId`, `tenantScope`, and composite cursor indexes) before optimizing application code.
- Avoid duplicate repository lookups in the same request path; fetch once, cache in local variables, and reuse for TTL/tag calculations.
- Webhook/event dispatch must not block command responses; emit asynchronously and isolate listener errors so request latency is not coupled to downstream I/O.
- Prefer batched reads/writes (`IN (...)`, bulk inserts) and bounded concurrency for storage/network operations to avoid N+1 and unbounded `Promise.all` spikes.
- For React Query, set explicit `staleTime` per domain volatility (reference data minutes, entry lists seconds) and avoid redundant narrow invalidations when broader keys already cover them.
- For large tables, enable row windowing/virtualization behind an explicit threshold rather than rendering all rows in the DOM.
- Debounce high-frequency filter inputs and cache synchronous storage lookups (like tenant slug reads) to reduce per-keystroke and per-request overhead.
