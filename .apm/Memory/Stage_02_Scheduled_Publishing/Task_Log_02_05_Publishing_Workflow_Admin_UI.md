---
agent: Frontend_Features
task_id: "2.5"
status: Success
failure_point: null
delegation: false
important_findings: false
compatibility_issues: false
---

## Summary
Built publishing workflow admin UI with status badges, schedule picker, publish actions, and publishing overview page. 17 tests pass.

## Details
- Status badge: color-coded (draft=gray, scheduled=blue, published=green, archived=yellow) with scheduled date display
- Schedule picker: date/time pickers for publishAt and unpublishAt, collapsible, with clear buttons
- Publish actions: context-appropriate buttons per status with confirmation dialogs
- Publishing overview: table of scheduled entries with collection filtering
- Integrated into entry list (status badge) and entry editor (picker + actions)
- Command builder updated with schedulePublish, scheduleUnpublish, cancelSchedule

## Output
- `apps/admin/src/features/scheduling/components/status-badge.tsx`
- `apps/admin/src/features/scheduling/components/schedule-picker.tsx`
- `apps/admin/src/features/scheduling/components/publish-actions.tsx`
- `apps/admin/src/features/scheduling/pages/overview.tsx`
- `apps/admin/src/routes/_authenticated/publishing/index.tsx`
- `apps/admin/src/features/scheduling/scheduling.test.tsx` (17 tests)
- Modified: command-builder.ts, sidebar-data.ts, entries-columns.tsx, entry-form.tsx

## Validation
17 tests pass. Status colors, picker, actions, confirmation dialogs all verified.

## Issues
None

## Next Steps
None — Stage 2 (Scheduled Publishing) complete.
