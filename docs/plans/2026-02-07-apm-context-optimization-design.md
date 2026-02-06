# APM 3.0 — Context-Optimized Phase Execution

**Date:** 2026-02-07
**Status:** Approved
**Goal:** Make `/apm-run` execute indefinitely until all phases and tasks complete, with clean context per phase, parallel task dispatch, and zero manual intervention.

---

## Architecture

Three layers:

```
Layer 1: Phase Orchestrator (shell script)
  └── Loops through phases, one fresh claude session per phase

Layer 2: Phase Runner (enhanced /apm-run)
  └── Phase-scoped execution with parallel batch dispatch

Layer 3: Hooks (guardrails)
  └── Stop hook prevents premature exit, PreCompact focuses compaction
```

### End-to-End Flow

```
User runs: ./scripts/apm-orchestrate.sh
  |-- Loop: read phase-status.json
  |-- Launch: claude -p "/apm-run phase:1" (fresh session)
  |     |-- Bootstrap: read memory files for phase 1
  |     |-- Batch 1: dispatch independent tasks in parallel
  |     |-- Collect results -> write logs -> unblock next batch
  |     |-- Batch 2: dispatch newly ready tasks in parallel
  |     |-- ... repeat until phase done
  |     |-- Write stage summary + update phase-status.json
  |     +-- Exit (Stop hook allows it)
  |-- Launch: claude -p "/apm-run phase:2" (fresh session)
  |     +-- ... same pattern
  |-- ... phases 3-8
  +-- "All phases complete." exit 0
```

### State Handoff Between Phases

All state lives in files. No context carries over between phase sessions.

- `.apm/phase-status.json` — Which phase is next, what's completed
- `.apm/Memory/Memory_Root.md` — Stage summaries, project state
- `.apm/Memory/Stage_NN_*/Task_Log_*.md` — Per-task memory logs
- `.apm/Implementation_Plan.md` — Task definitions and dependencies

---

## Layer 1: Phase Orchestrator

### `scripts/apm-orchestrate.sh`

```bash
#!/bin/bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATUS_FILE="$PROJECT_DIR/.apm/phase-status.json"

echo "APM Phase Orchestrator starting..."

while true; do
  # Read current state
  if [ ! -f "$STATUS_FILE" ]; then
    echo "Error: $STATUS_FILE not found. Run /apm-plan first."
    exit 1
  fi

  next_phase=$(jq -r '.next_phase' "$STATUS_FILE")
  total_phases=$(jq -r '.total_phases' "$STATUS_FILE")

  # Exit condition: all phases complete
  if [ "$next_phase" = "complete" ]; then
    echo ""
    echo "========================================="
    echo "  All $total_phases phases complete."
    echo "========================================="
    exit 0
  fi

  echo ""
  echo "-----------------------------------------"
  echo "  Starting Phase $next_phase of $total_phases"
  echo "-----------------------------------------"

  # Reset phase status to running
  jq '.current_status = "running"' "$STATUS_FILE" > "$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE"

  # Launch fresh session for this phase
  claude -p "/apm-run phase:$next_phase" \
    --allowedTools "Bash,Read,Write,Edit,Glob,Grep,Task,TaskCreate,TaskUpdate,TaskList,TaskGet" \
    --max-turns 200

  exit_code=$?

  # Check if phase succeeded
  if [ $exit_code -ne 0 ]; then
    echo ""
    echo "Phase $next_phase session exited with error (code: $exit_code). Pausing."
    echo "To resume, fix the issue and re-run this script."
    exit 1
  fi

  # Verify phase actually completed (guard against silent failures)
  current_status=$(jq -r '.current_status' "$STATUS_FILE")
  if [ "$current_status" != "phase_complete" ]; then
    echo ""
    echo "Phase $next_phase session ended but status is '$current_status', not 'phase_complete'. Pausing."
    exit 1
  fi

  echo "Phase $next_phase complete."
done
```

**Design decisions:**
- `--max-turns 200` gives each phase plenty of room but prevents runaway
- `--allowedTools` auto-approves common tools so it runs unattended
- If a phase session crashes, the script pauses rather than retrying blindly
- User can restart from any phase by editing `phase-status.json`

### `.apm/phase-status.json`

Created by `/apm-plan` at the end of planning:

```json
{
  "next_phase": 1,
  "total_phases": 8,
  "completed_phases": [],
  "current_status": "idle",
  "last_updated": "2026-02-07T00:00:00Z"
}
```

**Field semantics:**
- `next_phase`: Integer (1-indexed) or `"complete"` when all done
- `total_phases`: Total phase count from Implementation Plan
- `completed_phases`: Array of `{ "phase": N, "completed_at": "ISO8601" }`
- `current_status`: `"idle"` | `"running"` | `"phase_complete"` | `"failed"`

---

## Layer 2: Enhanced `/apm-run` Command

### Phase-Scoped Bootstrap

When invoked with `phase:N`:

1. Read `.apm/Implementation_Plan.md` — extract only Phase N tasks
2. Read `.apm/Memory/Memory_Root.md` — get stage summaries from prior phases (for cross-phase dependency context)
3. Read `.apm/Specifications.md` — only sections relevant to Phase N
4. Read `CLAUDE.md` — project standards (always loaded by Claude Code automatically)
5. Read `.apm/phase-status.json` — confirm phase N is the target
6. Do NOT read memory logs from prior phases unless a specific task has a cross-phase dependency

### Dependency Graph + Batch Grouping

Before dispatching any tasks, the Manager builds a dependency graph for the phase:

1. Parse all tasks in the target phase
2. Identify dependencies (both intra-phase and cross-phase)
3. Cross-phase dependencies are satisfied by definition (prior phase completed)
4. Group intra-phase tasks into batches:
   - **Batch 1:** Tasks with no intra-phase dependencies (all ready)
   - **Batch 2:** Tasks whose dependencies are all in Batch 1
   - **Batch N:** Tasks whose dependencies are all in prior batches

Example for Phase 1 (8 tasks):
```
Batch 1: Task 1.1 (infra), Task 1.2 (tooling)      — no deps
Batch 2: Task 1.3 (worker setup)                     — deps: 1.1
         Task 1.7 (admin build)                       — deps: 1.3... wait, 1.3 is in batch 2
```

Actual batching is computed at runtime from the Implementation Plan dependency graph.

### Batch Dispatch Loop

Replaces the sequential Task Cycle:

```
1. Compute next ready batch (tasks with all deps satisfied)
2. For each task in batch:
   - Construct worker prompt (per task-dispatch skill)
   - Select model tier
3. Dispatch ALL batch tasks simultaneously via multiple Task() calls in one message
4. Collect all subagent results
5. For each result:
   - Write memory log
   - Make coordination decision (proceed/followup/artifact-mod)
6. Handle any follow-ups (re-dispatch failed tasks)
7. Mark completed tasks via TaskUpdate
8. Repeat from step 1 until no tasks remain
```

### Phase Exit Protocol

When all phase tasks are complete:

1. Write Stage Summary to Memory Root (per coordination skill)
2. Update `.apm/phase-status.json`:
   ```json
   {
     "next_phase": N+1,  // or "complete" if last phase
     "completed_phases": [..., { "phase": N, "completed_at": "..." }],
     "current_status": "phase_complete"
   }
   ```
3. Stop responding — the Stop hook checks `current_status` and allows exit

### Standalone Mode (Backward Compatibility)

If invoked without `phase:N` (user runs `/apm-run` manually in interactive mode):
- Read `phase-status.json` to find the current phase
- Run in interactive mode with the same batch dispatch logic
- User can intervene between batches
- Does NOT auto-exit; waits for user input between phases

---

## Layer 3: Hooks

### Stop Hook — Prevent Premature Exit

**`.claude/settings.local.json`** (or project settings):

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "scripts/apm-check-phase.sh"
          }
        ]
      }
    ]
  }
}
```

### `scripts/apm-check-phase.sh`

```bash
#!/bin/bash
STATUS_FILE=".apm/phase-status.json"

# If no status file, allow stop (not in APM mode)
if [ ! -f "$STATUS_FILE" ]; then
  exit 0
fi

CURRENT_STATUS=$(jq -r '.current_status' "$STATUS_FILE")

# If phase is marked complete, allow stop
if [ "$CURRENT_STATUS" = "phase_complete" ] || [ "$CURRENT_STATUS" = "idle" ]; then
  exit 0
fi

# Phase still running — push Claude to continue
PHASE=$(jq -r '.next_phase' "$STATUS_FILE")
echo "Phase $PHASE has incomplete tasks. Continue dispatching the next batch." >&2
exit 2
```

**Behavior:**
- Exit 0: Allow Claude to stop (phase is done or not in APM mode)
- Exit 2: Block stop, feed message back to Claude as feedback

### PreCompact Hook — Focus Compaction

```json
{
  "hooks": {
    "PreCompact": [
      {
        "matcher": "auto",
        "hooks": [
          {
            "type": "command",
            "command": "echo 'Focus compaction on current phase tasks only. Discard completed subagent result details. Preserve: current phase number, task dependency graph, pending task IDs, batch progress.'"
          }
        ]
      }
    ]
  }
}
```

---

## File Inventory

### New Files (3)

| File | Purpose |
|------|---------|
| `scripts/apm-orchestrate.sh` | Phase loop — launches fresh sessions |
| `scripts/apm-check-phase.sh` | Stop hook — prevents premature exit |
| `.apm/phase-status.json` | Cross-session state (created by `/apm-plan`) |

### Modified Files (4)

| File | Change |
|------|--------|
| `.claude/commands/apm-run.md` | Rewrite: phase-scoped execution, batch dispatch loop, phase exit protocol, standalone fallback |
| `.claude/settings.local.json` | Add Stop and PreCompact hooks |
| `.claude/skills/task-dispatch/SKILL.md` | Add parallel dispatch section (multiple Task calls in one message) |
| `.claude/skills/coordination/SKILL.md` | Add batch result collection procedure, phase exit protocol |

### Modified by `/apm-plan` (1)

| File | Change |
|------|--------|
| `.claude/commands/apm-plan.md` | Add phase-status.json creation at end of planning |

### Unchanged Files (5)

| File | Why |
|------|-----|
| `.claude/commands/apm-review.md` | Read-only, no changes needed |
| `.claude/skills/delegate-debug/SKILL.md` | Delegation unchanged |
| `.claude/skills/delegate-research/SKILL.md` | Delegation unchanged |
| `.claude/skills/work-breakdown/SKILL.md` | Planning unchanged |
| `.claude/skills/context-gathering/SKILL.md` | Planning unchanged |

---

## Context Budget Per Phase Session

Estimated token usage for a phase session:

| Component | Tokens | Notes |
|-----------|--------|-------|
| CLAUDE.md | ~1,500 | Always loaded |
| System prompt + skills | ~3,000 | Loaded at start |
| Implementation Plan (phase subset) | ~1,000 | Only current phase |
| Memory Root (summaries) | ~500 | Grows ~300/phase |
| Specs (phase-relevant) | ~500 | Extracted subset |
| Per-task dispatch prompt | ~800 | Shed after subagent returns |
| Per-task result + log writing | ~600 | Shed after coordination decision |
| Batch overhead (5 tasks parallel) | ~3,000 | Peak during collection |
| **Total per phase (steady state)** | **~10,000-15,000** | **Well within 200k** |

Versus current approach: accumulates ~10k per task across all phases = ~80k+ by Phase 4.

---

## Migration Path

1. Implement the new files and modifications
2. Re-run `/apm-plan` to generate `phase-status.json` for the existing project
3. Set `next_phase` to the first incomplete phase (likely 5, since 1-4 appear done)
4. Run `./scripts/apm-orchestrate.sh` to execute remaining phases
